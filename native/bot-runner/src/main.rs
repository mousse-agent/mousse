//! Mousse's command runner on Windows: runs one of a bot's commands in a Job object of its own, so that a stop, a
//! revoked permission or the end of the command ends everything it started, including a program that detached itself
//! (`start /b`, `Start-Process`). Mousse's daemon starts it (`src/mms/bots/sandbox/commandRunner.ts`).
//!
//! `mousse-bot-run <command line>` makes an unnamed job with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and neither
//! breakaway limit, creates the program of the command line suspended, with this helper's own environment, folder and
//! standard handles, puts it in the job, and only then lets it run. No line of the command runs outside the job.
//!
//! When the program exits, whatever it left running in the job is ended, a line on standard error says how many, and
//! the helper exits with the program's exit code. When the helper itself is ended (Mousse's stop), its handle to the
//! job closes and Windows ends every program in the job.
//!
//! The program could not be started in the job (the job could not be made or joined, or the program could not be
//! created): exit code 125 with one line on standard error that starts with `mousse-bot-run: `. The command never ran.
//!
//! What this cannot do: hold a program that a service outside the job starts for the command (the Task Scheduler,
//! WMI, an out-of-process COM server), or one that changes its own job's limits; the job is the user's, like the
//! user's other objects.

#[cfg(not(windows))]
fn main() {
    eprintln!("mousse-bot-run: this helper runs on Windows only");
    std::process::exit(125);
}

#[cfg(windows)]
fn main() {
    runner::main()
}

#[cfg(windows)]
mod runner {
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, GetExitCodeProcess, ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_SUSPENDED,
        CREATE_UNICODE_ENVIRONMENT, INFINITE, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
    };

    /// The exit code of a command that never ran.
    const NOT_STARTED: i32 = 125;

    fn fail(what: &str) -> ! {
        // Read before anything else can change it.
        let code = unsafe { GetLastError() };
        eprintln!("mousse-bot-run: {what} (error {code})");
        std::process::exit(NOT_STARTED);
    }

    pub fn main() {
        let mut args = std::env::args_os().skip(1);
        let (Some(line), None) = (args.next(), args.next()) else {
            eprintln!("mousse-bot-run: give one command line");
            std::process::exit(NOT_STARTED);
        };
        let mut wide: Vec<u16> = line.encode_wide().collect();
        if wide.is_empty() || wide.contains(&0) {
            eprintln!("mousse-bot-run: the command line is empty or holds a NUL");
            std::process::exit(NOT_STARTED);
        }
        wide.push(0);

        unsafe {
            // Unnamed, and its handle is not inherited: only this helper holds it, so it closes when the helper ends.
            let job = CreateJobObjectW(null(), null());
            if job.is_null() {
                fail("the job could not be made");
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                fail("the job's limits could not be set");
            }

            let mut startup: STARTUPINFOW = zeroed();
            startup.cb = size_of::<STARTUPINFOW>() as u32;
            startup.dwFlags = STARTF_USESTDHANDLES;
            startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
            startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
            startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
            let mut process: PROCESS_INFORMATION = zeroed();
            if CreateProcessW(
                null(),
                wide.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                null(),
                null(),
                &startup,
                &mut process,
            ) == 0
            {
                fail("the command could not be started");
            }
            if AssignProcessToJobObject(job, process.hProcess) == 0 {
                let code = GetLastError();
                TerminateProcess(process.hProcess, NOT_STARTED as u32);
                eprintln!("mousse-bot-run: the command could not be put in its job (error {code})");
                std::process::exit(NOT_STARTED);
            }
            if ResumeThread(process.hThread) == u32::MAX {
                let code = GetLastError();
                TerminateJobObject(job, NOT_STARTED as u32);
                eprintln!("mousse-bot-run: the command could not be let run (error {code})");
                std::process::exit(NOT_STARTED);
            }
            CloseHandle(process.hThread);

            let mut exit: u32 = 1;
            if WaitForSingleObject(process.hProcess, INFINITE) != WAIT_OBJECT_0 || GetExitCodeProcess(process.hProcess, &mut exit) == 0 {
                exit = 1;
            }
            CloseHandle(process.hProcess);
            let left = active(job);
            if left > 0 {
                // Said as done only when Windows ended them; closing the job below ends them anyway.
                if TerminateJobObject(job, 1) != 0 {
                    let programs = if left == 1 { "1 program".to_string() } else { format!("{left} programs") };
                    eprintln!("mousse-bot-run: Mousse ended {programs} the command left running.");
                } else {
                    eprintln!("mousse-bot-run: {left} program(s) were still running when the command exited.");
                }
            }
            CloseHandle(job);
            std::process::exit(exit as i32);
        }
    }

    /// How many programs are in the job now.
    unsafe fn active(job: HANDLE) -> u32 {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
        if QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            &mut info as *mut _ as *mut _,
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            null_mut(),
        ) == 0
        {
            return 0;
        }
        info.ActiveProcesses
    }
}
