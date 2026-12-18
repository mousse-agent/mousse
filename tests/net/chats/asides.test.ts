import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, profile } from './helpers'
import { decodeEnvelope } from '../../../src/mms/net/sync/codec'

afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close()})
async function linked(){
  const host=await profile(),creator=await profile(),recipient=await profile(),outsider=await profile(),group=await host.createGroup(),binding=host.services.chatNetwork.publish({chatId:group.id,publicationId:'aside-group'})
  async function join(member:Awaited<ReturnType<typeof profile>>,bindingId:string){
    const id=member.services.spaces.client.prepareJoin(host.services.spaces.host.invite(binding.space).text)
    await member.services.spaces.client.join(id);await member.services.spaces.client.connect(binding.space)
    return member.services.chatNetwork.bind({bindingId,space:binding.space,channel:binding.channel})
  }
  const created=await join(creator,'creator-chat'),received=await join(recipient,'recipient-chat'),outside=await join(outsider,'outsider-chat')
  return{host,creator,recipient,outsider,group,binding,created,received,outside,participants:[creator.services.net.runtime().identity.self()!.user,recipient.services.net.runtime().identity.self()!.user]}
}

it('publishes an ordinary foreign human aside with explicit audience and discovers/decrypts only through actual protected TLS',async()=>{
  const f=await linked(),request={chatId:f.created.id,asideId:'human-aside',participants:f.participants}
  const [one,two]=await Promise.all([f.creator.services.chatNetwork.asideCreate(request),f.creator.services.chatNetwork.asideCreate(request)])
  expect(two.stream).toBe(one.stream);expect(one.state).toBe('sent');expect(one.participants).toEqual([...f.participants].sort())
  expect(f.host.services.spaces.store.getById(f.binding.channel,one.opening)?.seq).toBe(1)
  const original=f.creator.services.net.runtime().outbox.get(one.control)!
  expect(f.host.services.spaces.store.getById(one.stream,one.control)?.envelope).toEqual(original.envelope)
  const text='PRIVATE HUMAN CANARY'
  const [a,b]=await Promise.all([f.creator.services.chatNetwork.asideSend({chatId:f.created.id,stream:one.stream,text,clientMessageId:'private-original'}),f.creator.services.chatNetwork.asideSend({chatId:f.created.id,stream:one.stream,text,clientMessageId:'private-original'})])
  expect(b.delivery.id).toBe(a.delivery.id);expect(a.delivery.state).toBe('sent')
  const [next,last]=await Promise.all(['next','last'].map(clientMessageId=>f.creator.services.chatNetwork.asideSend({chatId:f.created.id,stream:one.stream,text:clientMessageId,clientMessageId})))
  expect(next.delivery.state).toBe('sent');expect(last.delivery.state).toBe('sent')
  expect(next.delivery.position!.seq).toBe(3);expect(last.delivery.position!.seq).toBe(4)

  const stored=f.host.services.spaces.store.getById(one.stream,a.delivery.id)!,envelope=decodeEnvelope(stored.envelope).envelope
  expect(envelope.body).toBeUndefined();expect(envelope.sealed).toBeDefined();expect(Buffer.from(stored.envelope).toString()).not.toContain(text)
  await vi.waitFor(()=>expect(f.recipient.services.spaces.store.getById(f.binding.channel,one.opening)).toBeDefined())
  const view=await f.recipient.services.chatNetwork.asideGet({chatId:f.received.id,stream:one.stream})
  expect(view.private).toBe(true);expect(view.records.find(row=>row.envelope.id===a.delivery.id)?.privateBody).toEqual({text})
  const creatorView=await f.creator.services.chatNetwork.asideGet({chatId:f.created.id,stream:one.stream})
  expect(creatorView.records.find(row=>row.envelope.id===a.delivery.id)?.privateBody).toEqual({text})
  expect(view.audience).toEqual({controller:f.participants[0],participants:[...f.participants].sort(),keyEpoch:1,visibilityEpoch:1})
  expect(JSON.stringify(f.recipient.services.chatNetwork.get(f.received.id))).not.toContain(text)
  expect(JSON.stringify(f.host.services.chatNetwork.get(f.group.id))).not.toContain(text)
  await expect(f.outsider.services.chatNetwork.work({chatId:f.outside.id,stream:one.stream})).rejects.toThrow()
  await expect(f.host.services.chatNetwork.work({chatId:f.group.id,stream:one.stream})).rejects.toThrow()
  await expect(f.creator.services.chatNetwork.asideCreate({...request,participants:[f.participants[0]]})).rejects.toMatchObject({code:'conflict'})
  await expect(f.creator.services.chatNetwork.asideSend({chatId:f.created.id,stream:one.stream,text:'changed',clientMessageId:'private-original'})).rejects.toMatchObject({code:'conflict'})
  expect(f.creator.contexts).toHaveLength(0);expect(f.recipient.contexts).toHaveLength(0)
},30000)

it('keeps an aside read and send owned until both finish when they overlap during actual TLS subscription catchup',async()=>{
  const f=await linked(),created=await f.creator.services.chatNetwork.asideCreate({chatId:f.created.id,asideId:'read-send-overlap',participants:f.participants})
  await f.creator.services.chatNetwork.asideGet({chatId:f.created.id,stream:created.stream})
  const source=f.host.services.net.session(f.creator.services.net.runtime().identity.self()!.node) as any,client=f.creator.services.spaces.session(f.binding.space)!,send=source.send.bind(source),subscribe=client.subscribe.bind(client)
  let entered!:()=>void,release!:()=>void,held=false
  const started=new Promise<void>(resolve=>{entered=resolve}),gate=new Promise<void>(resolve=>{release=resolve}),handlers:Array<{onError(code:'cancelled'):void}>=[]
  const capture=vi.spyOn(client,'subscribe').mockImplementation((stream,listener)=>{if(stream===created.stream)handlers.push(listener);return subscribe(stream,listener)})
  const pause=vi.spyOn(source,'send').mockImplementation(async(header:any,parts:any,signal:any)=>{if(!held&&header.t==='caughtUp'&&header.stream===created.stream){held=true;entered();await gate}return send(header,parts,signal)})
  const sending=f.creator.services.chatNetwork.asideSend({chatId:f.created.id,stream:created.stream,text:'overlapping private original',clientMessageId:'overlap-original'})
  let reading:ReturnType<typeof f.creator.services.chatNetwork.asideGet>|undefined
  try{
    await started
    reading=f.creator.services.chatNetwork.asideGet({chatId:f.created.id,stream:created.stream})
    expect(f.creator.services.chatNetwork.activeCount()).toBeGreaterThan(0)
    await new Promise(resolve=>setTimeout(resolve,100));release()
    const complete=Promise.all([sending,reading]).then(()=>true)
    expect(await Promise.race([complete,new Promise(resolve=>setTimeout(()=>resolve(false),2000))])).toBe(true)
    const [sent,view]=await Promise.all([sending,reading])
    expect(sent.delivery.state).toBe('sent');expect(view.records.find(row=>row.envelope.id===sent.delivery.id)?.privateBody).toEqual({text:'overlapping private original'})
  }finally{
    release();pause.mockRestore();capture.mockRestore()
    // Drain a cancelled reader after observing the original failure. This
    // cleanup does not alter the actual protocol path under assertion.
    for(const listener of handlers)listener.onError('cancelled')
    await Promise.allSettled([sending,...(reading?[reading]:[])])
  }
},30000)
