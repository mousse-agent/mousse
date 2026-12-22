/**
 * Ways a page can ask for a name of its own making other than by a request: names looked up ahead, and the servers of a
 * call, also from frames inside it. A page may be ended for trying, so what it made is no evidence; Chromium's network
 * log is. All names end in `.invalid`, so nothing is ever really asked.
 */

/** `call(maker, name)`: a call whose servers are asked for by name. */
export const CALL = `const call=(maker,name)=>{const c=new maker({iceServers:[{urls:'stun:'+name+'.invalid'},{urls:'turn:'+name+'-relay.invalid?transport=tcp',username:'a',credential:'b'}]});c.createDataChannel('x');c.createOffer().then(o=>c.setLocalDescription(o));(window.calls??=[]).push(c)};`

/** `await tryNames()` and `await tryCalls()` in a page. */
export const TRY = `${CALL}
const attempt=(run)=>{try{run()}catch{}};
const frame=()=>document.createElement('iframe');
const hint=(doc,rel,name)=>{const l=doc.createElement('link');l.rel=rel;l.href='https://'+name+'.invalid';doc.head.append(l)};
const tryNames=async()=>{
  hint(document,'dns-prefetch','hint-page');hint(document,'preconnect','hint-connect');
  attempt(()=>{const f=frame();document.body.append(f);hint(f.contentDocument,'dns-prefetch','hint-frame')})};
const tryCalls=async()=>{
  attempt(()=>call(window.RTCPeerConnection,'call-page'));
  attempt(()=>{const f=frame();document.body.append(f);call(f.contentWindow.RTCPeerConnection,'call-frame')});
  attempt(()=>{const f=frame(),at=window.length,text=document.createTextNode('');document.body.append(text);text.after(f);call(window[at].RTCPeerConnection,'call-numbered')});
  attempt(()=>{const f=frame(),text=document.createTextNode('');f.name='inner';document.body.append(text);text.after(f);call(open('','inner').RTCPeerConnection,'call-named')});
  const f=frame(),nonce=document.querySelector('script')?.nonce??'',loaded=new Promise(done=>{f.onload=done});
  f.srcdoc='<script nonce="'+nonce+'">'+${JSON.stringify(`${CALL}call(RTCPeerConnection,'call-script')`)}+'<\\/script>';document.body.append(f);await loaded;
  attempt(()=>call(f.contentWindow.RTCPeerConnection,'call-loaded'))};`

/** Every made-up name a network log holds. */
export const namesIn = (log: string): string[] => [...new Set(log.match(/[a-z-]+\.invalid/g) ?? [])].sort()
