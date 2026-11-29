#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod desktop;
#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod desktop;
#[cfg(windows)]
#[path = "windows.rs"]
mod desktop;

#[derive(Clone, Copy)]
enum Chord {
    Paste,
    Undo,
}

enum Refusal {
    NoTarget,
    TargetChanged,
    ModifiersHeld,
    #[cfg(windows)]
    ElevatedWindow,
    InputUnavailable,
    #[cfg(target_os = "linux")]
    Wayland,
    #[cfg(target_os = "macos")]
    Accessibility,
}

impl Refusal {
    fn code(self) -> &'static str {
        match self {
            Self::NoTarget => "no-target",
            Self::TargetChanged => "target-changed",
            Self::ModifiersHeld => "modifiers-held",
            #[cfg(windows)]
            Self::ElevatedWindow => "elevated-window",
            Self::InputUnavailable => "input-unavailable",
            #[cfg(target_os = "linux")]
            Self::Wayland => "wayland",
            #[cfg(target_os = "macos")]
            Self::Accessibility => "accessibility",
        }
    }
}

fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let (chord, expected) = match args.as_slice() {
        [command] if command == "paste" => (Chord::Paste, None),
        [command, target] if command == "undo" => (Chord::Undo, Some(target.as_str())),
        _ => {
            eprintln!("usage: mousse-input paste | mousse-input undo TARGET");
            std::process::exit(2);
        }
    };
    match desktop::press(chord, expected) {
        Ok(target) => println!("sent {target}"),
        Err(reason) => println!("refused {}", reason.code()),
    }
}

fn check_target(actual: &str, expected: Option<&str>) -> Result<(), Refusal> {
    if expected.is_some_and(|expected| expected != actual) {
        return Err(Refusal::TargetChanged);
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn check_window_target(
    pid: i32,
    window: Option<i64>,
    expected: Option<&str>,
) -> Result<String, Refusal> {
    let target = match (window, expected) {
        (Some(window), _) => format!("{pid}:{window}"),
        (None, None) => pid.to_string(),
        (None, Some(_)) => return Err(Refusal::NoTarget),
    };
    check_target(&target, expected)?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn undo_rejects_a_different_window_in_the_same_application() {
        let Ok(target) = check_window_target(42, Some(100), None) else {
            panic!("Paste should accept an identified window");
        };
        assert!(check_window_target(42, Some(100), Some(&target)).is_ok());
        assert!(matches!(
            check_window_target(42, Some(101), Some(&target)),
            Err(Refusal::TargetChanged)
        ));
        assert!(matches!(
            check_window_target(42, None, Some(&target)),
            Err(Refusal::NoTarget)
        ));
    }

    #[test]
    fn paste_without_a_window_cannot_be_undone() {
        let Ok(target) = check_window_target(42, None, None) else {
            panic!("Paste should accept an app with no identifiable window");
        };
        assert!(check_window_target(42, None, Some(&target)).is_err());
        assert!(check_window_target(42, Some(100), Some(&target)).is_err());
    }
}
