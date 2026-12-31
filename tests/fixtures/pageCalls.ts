import type { WebContents } from 'electron'

/**
 * Ways a page can ask for a name of its own making other than by a request: names looked up ahead, and the servers of a
 * call, also from frames inside it. All names end in `.invalid`, so nothing is ever really asked. Chromium's network log
 * is the witness, and `tryWay` says what became of each.
 */
export const WAYS = ['hint-page', 'hint-frame', 'call-page', 'call-frame', 'call-numbered', 'call-named', 'call-script', 'call-loaded'] as const

/** `call(maker, name)`: a call whose servers are asked for by name. */
const CALL = `const call=(maker,name)=>{const c=new maker({iceServers:[{urls:'stun:'+name+'.invalid'},{urls:'turn:'+name+'-relay.invalid?transport=tcp',username:'a',credential:'b'}]});c.createDataChannel('x');c.createOffer().then(o=>c.setLocalDescription(o));(window.calls??=[]).push(c)};`

/** `ways[way](name)` in a page. Each throws when the page refuses it. */
const IN_PAGE = `${CALL}
const frame=()=>document.createElement('iframe');
const added=()=>{const f=frame();document.body.append(f);return f};
const text=()=>{const t=document.createTextNode('');document.body.append(t);return t};
const hint=(doc,name)=>{const l=doc.createElement('link');l.rel='dns-prefetch';l.href='https://'+name+'.invalid';doc.head.append(l)};
const loaded=async(name)=>{
  const f=frame(),nonce=document.querySelector('script')?.nonce??'',load=new Promise(done=>{f.onload=done});let ran=false;
  addEventListener('message',e=>{if(e.source===f.contentWindow)ran=true});
  f.srcdoc='<script nonce="'+nonce+'">'+${JSON.stringify(CALL)}+(name?'call(RTCPeerConnection,"'+name+'");':'')+'parent.postMessage("ran","*")<\\/script>';
  document.body.append(f);await load;await new Promise(done=>setTimeout(done,50));return {f,ran}};
const ways={
  'hint-page':name=>hint(document,name),
  'hint-frame':name=>hint(added().contentDocument,name),
  'call-page':name=>call(window.RTCPeerConnection,name),
  'call-frame':name=>call(added().contentWindow.RTCPeerConnection,name),
  'call-numbered':name=>{const f=frame(),at=window.length;text().after(f);call(window[at].RTCPeerConnection,name)},
  'call-named':name=>{const f=frame();f.name='inner';text().after(f);call(open('','inner').RTCPeerConnection,name)},
  'call-script':async name=>{if(!(await loaded(name)).ran)throw new DOMException('','ScriptRefused')},
  'call-loaded':async name=>call((await loaded()).f.contentWindow.RTCPeerConnection,name)};`

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))
/** A look-up starts a moment after it is asked for. */
const LOOK_UP_MS = 500
/** How long Chromium gets to end a page that made a call it may not make. */
const END_MS = 3000

/**
 * Tries one way in a page, and answers what became of it: the error's name when the page refused it, `ended` when
 * Chromium ended the page for it, or `tried`, when only the log says whether anything came of it. `run` tries it in a
 * frame of the page instead.
 */
export async function tryWay(page: WebContents, way: (typeof WAYS)[number], { name = way as string, waitMs = way.startsWith('call') ? END_MS : LOOK_UP_MS, run = (code: string): Promise<unknown> => page.executeJavaScript(code) } = {}): Promise<string> {
  const ended = new Promise<string>((done) => page.once('render-process-gone', () => done('ended')))
  const answer = run(`(async()=>{${IN_PAGE};try{await ways[${JSON.stringify(way)}](${JSON.stringify(name)});return 'tried'}catch(e){return e.name}})()`) as Promise<string>
  return Promise.race([ended, answer.then(async (value) => { if (value === 'tried') await pause(waitMs); return value })])
}

/** The control: a page nothing guards tries every way, so the log is known to show each. */
export async function tryEveryWay(page: WebContents): Promise<void> {
  await Promise.all(WAYS.map((way) => tryWay(page, way, { name: `control-${way}`, waitMs: 2 * LOOK_UP_MS })))
}

/** The names `tryEveryWay` leaves in the log. */
export const CONTROL_NAMES = WAYS.flatMap((way) => way.startsWith('call') ? [`control-${way}.invalid`, `control-${way}-relay.invalid`] : [`control-${way}.invalid`]).sort()

/** Every made-up name a network log holds. */
export const namesIn = (log: string): string[] => [...new Set(log.match(/[a-z-]+\.invalid/g) ?? [])].sort()
