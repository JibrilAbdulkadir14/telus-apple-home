'use strict'
// Node 20+. Uses the existing local Sony pairing. No npm installation.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), { randomBytes } = require('node:crypto')
const { isIPv4 } = require('node:net')
const assert = require('node:assert/strict')
const home = path.join(os.homedir(), '.homebridge')
const file = path.join(home, 'config.json')
const privateIP = ip => isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)

function readConfig() {
  assert(fs.lstatSync(file).isFile(), 'Expected regular Homebridge config')
  const raw = fs.readFileSync(file,'utf8')
  const cfg = JSON.parse(raw)
  const platforms = cfg.platforms.filter(p => p?.platform === 'BraviaPlatform')
  assert(platforms.length === 1, 'Expected one BraviaPlatform')
  const tvs = platforms[0].tvs
  assert(Array.isArray(tvs) && tvs.length && tvs.every(t => typeof t?.name === 'string' && t.name && !/[\\/]/.test(t.name)), 'Check Sony TV names')
  return {raw,cfg,tvs}
}

function clean() {
  const {raw,cfg,tvs} = readConfig()
  const changed = tvs.filter(t => t.volumeAccessory === true)
  if (!changed.length) return console.log('Sony fan/light sliders already disabled.')
  for (const tv of changed) tv.volumeAccessory = false
  const dir = fs.mkdtempSync(path.join(home,'sony-volume-'))
  const backup = path.join(dir,'before.json'), tmp = path.join(dir,'new.json')
  const opts = {flag:'wx', mode:0o600}
  fs.writeFileSync(backup,raw,opts)
  console.log('Private backup:',backup)
  fs.writeFileSync(tmp,JSON.stringify(cfg,null,4)+'\n',opts)
  assert.deepEqual(JSON.parse(fs.readFileSync(tmp,'utf8')),cfg)
  assert(fs.readFileSync(file,'utf8') === raw,'Settings changed. Retry.')
  fs.renameSync(tmp,file)
  console.log('Disabled Sony sliders:',changed.map(t=>t.name).join(', '),'. Restart the Sony child bridge.')
}

function sony(tv) {
  assert(privateIP(tv.ip),'Expected a private Sony IPv4 address')
  const headers = {}
  if (tv.psk) headers['X-Auth-PSK'] = tv.psk
  else {
    const cookie = path.join(home,'plugin-persist','homebridge-bravia','sonycookie_'+tv.name)
    assert(fs.existsSync(cookie),'Pair this TV in the Sony plugin first')
    headers.Cookie = fs.readFileSync(cookie,'utf8').split(';')[0].trim()
  }
  return async (service,method,params=[]) => {
    const ir = service === 'IRCC'
    const body = ir ? '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:X_SendIRCC xmlns:u="urn:schemas-sony-com:service:IRCC:1"><IRCCCode>'+method+'</IRCCCode></u:X_SendIRCC></s:Body></s:Envelope>'
      : JSON.stringify({id:1,method,params,version:'1.0'})
    const res = await fetch('http://'+tv.ip+'/sony/'+service,{method:'POST',body,redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{...headers,...(ir?{'Content-Type':'text/xml; charset=utf-8',SOAPACTION:'"urn:schemas-sony-com:service:IRCC:1#X_SendIRCC"'}:{'Content-Type':'application/json'})}})
    assert(res.ok,'Sony HTTP '+res.status+'. Check power and Sony pairing.')
    if (ir) { assert(!/Fault/i.test(await res.text()),'Sony rejected channel command'); return }
    const json = await res.json()
    assert(!json.error && Array.isArray(json.result),'Sony rejected '+method+'. Check pairing and active input.')
    return json.result[0]
  }
}

const hdmi = /^extInput:hdmi\?port=([1-4])$/
async function action(call,cmd,value,source) {
  if (cmd === 'volume') {
    assert(Number.isInteger(value) && value>=0 && value<=100,'Invalid volume')
    await call('audio','setAudioVolume',[{target:'speaker',volume:String(value)}])
  } else if (cmd === 'read') {
    const rows = await call('audio','getVolumeInformation')
    const v = rows.find(r=>r.target==='speaker')
    assert(v && Number.isInteger(v.volume),'No TV speaker level returned')
    return {volume:v.volume, muted:v.mute}
  } else {
    assert(hdmi.test(source),'No TELUS HDMI selected')
    if (cmd === 'telus') await call('avContent','setPlayContent',[{uri:source}])
    else {
      assert(cmd==='up'||cmd==='down','Unknown command')
      const current = await call('avContent','getPlayingContentInfo')
      assert(current?.uri===source,'Select the TELUS HDMI input first')
      await call('IRCC',cmd==='up'?'AAAAAQAAAAEAAAAQAw==':'AAAAAQAAAAEAAAARAw==')
      return {message:'Sent to Sony. Check that the TELUS channel actually changed.'}
    }
  }
  return {message:'Sony accepted the command.'}
}

function page(tvs,family,source) {
  const names = JSON.stringify(tvs.map(t=>t.name)).replaceAll('<','\\u003c')
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sony remote</title>
<style>body{max-width:420px;margin:5vh auto;padding:18px;background:#101724;color:white;font:18px system-ui}section{padding:20px;background:#202e44;border-radius:20px;margin:18px 0}button{background:#acebdc;color:#102336;border:0;border-radius:12px;padding:14px;font:inherit;margin:5px}input{width:100%;accent-color:#74e5c6;height:44px}p{color:#c1d3ef;font-size:15px}</style>
<h1>Sony remote</h1>TV speaker volume
<script>
const names=${names}
names.forEach((name,i)=>{
 const box=document.createElement('section')
 document.body.append(box)
 box.innerHTML='<h2></h2><output></output><input type="range" min="0" max="100" disabled aria-label="TV volume"><button>Refresh</button><p></p>'
 box.querySelector('h2').textContent=name
 const slider=box.querySelector('input'), label=box.querySelector('output'), note=box.querySelector('p')
 async function send(cmd,value){
   if(box.busy)return
   box.busy=true
   slider.disabled=true
   note.textContent='Connecting…'
   try{
     const r=await fetch('/control',{method:'POST',headers:{Authorization:'Bearer '+location.hash.slice(1)},body:JSON.stringify({i,cmd,value})})
     const data=await r.json()
     if(!r.ok)throw Error(data.error)
     if(cmd==='read'){slider.value=data.volume;label.textContent=data.volume+(data.muted?' · Muted':'')}
     slider.disabled=false
     note.textContent=data.message||''
   }catch(e){note.textContent=e.message+' Tap Refresh.'}
   finally{box.busy=false}
 }
 slider.oninput=()=>label.textContent=slider.value
 slider.onchange=()=>{if(+slider.value>40&&!confirm('Set TV volume to '+slider.value+'?'))return send('read');send('volume',+slider.value)}
 box.querySelector('button').onclick=()=>send('read')
 if(i===${family} && ${Boolean(source)})for(const [cmd,title] of [['telus','TELUS · HDMI ${source?.slice(-1)||""}'],['down','CH −'],['up','CH +']]){
   const b=document.createElement('button');b.textContent=title;b.onclick=()=>send(cmd);box.append(b)
 }
 send('read')
})
</script>`
}

function remote(tvs,family,source,host) {
  const key = randomBytes(24).toString('hex')
  const server = http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Frame-Options','DENY')
    res.setHeader('Referrer-Policy','no-referrer')
    const addr=host+':'+server.address().port
    if(req.headers.host!==addr){res.writeHead(403);return res.end()}
    if(req.method==='GET' && req.url==='/'){
      res.setHeader('Content-Type','text/html; charset=utf-8')
      return res.end(page(tvs,family,source))
    }
    res.setHeader('Content-Type','application/json')
    if(req.method!=='POST'||req.url!=='/control'||req.headers.authorization!=='Bearer '+key||req.headers.origin!=='http://'+addr){
      res.writeHead(403);return res.end('{"error":"Open the full Terminal link"}')
    }
    try{
      let body=''
      for await(const chunk of req){body+=chunk;assert(body.length<512,'Invalid request')}
      const {i,cmd,value}=JSON.parse(body)
      assert(Number.isInteger(i)&&tvs[i],'Invalid TV')
      res.end(JSON.stringify(await action(sony(tvs[i]),cmd,value,i===family?source:null)))
    }catch(e){
      res.writeHead(400)
      res.end(JSON.stringify({error:e.code==='ERR_ASSERTION'?e.message:'Check TV power, Wi-Fi and pairing.'}))
    }
  })
  server.listen(0,host,()=>console.log('Open this private link. Control+C stops the remote.\nhttp://'+host+':'+server.address().port+'/#'+key))
  return server
}

async function main(){
  const args=process.argv.slice(2)
  if(args.length===1 && args[0]==='--clean')return clean()
  assert(args.every(a=>['--phone','--audio'].includes(a)),'Use --clean alone or --phone and/or --audio')
  const {tvs}=readConfig()
  let family=-1,source
  if(!args.includes('--audio')){
    const matches=tvs.filter(t=>/family[ _-]*room/i.test(t.name))
    assert(matches.length===1,'Expected one Family Room TV. Use --audio for volume only.')
    family=tvs.indexOf(matches[0])
    const call=sony(tvs[family])
    const info=await call('system','getSystemInformation')
    assert(/^(?:XBR-75X800H)$/i.test(info?.model),'Expected Family Room XBR-75X800H. Check Sony settings.')
    const current=await call('avContent','getPlayingContentInfo')
    assert(hdmi.test(current?.uri),'Switch to the TELUS HDMI input first or use --audio')
    source=current.uri
    const rl=require('node:readline/promises').createInterface({input:process.stdin,output:process.stdout})
    try {
      const reply=await rl.question('Is live TELUS TV showing on the Family Room 75-inch TV on HDMI '+source.slice(-1)+'? Type YES: ')
      assert(reply.trim()==='YES','Stopped without changes')
    }finally{rl.close()}
  }
  let host='127.0.0.1'
  if(args.includes('--phone')){
    const socket=require('node:dgram').createSocket('udp4')
    const ip=tvs[family<0?0:family].ip
    assert(privateIP(ip),'Check Sony IP')
    try{
      await new Promise((ok,fail)=>{socket.once('error',fail);socket.connect(80,ip,ok)})
      host=socket.address().address
      assert(privateIP(host),'Expected home LAN')
    }finally{socket.close()}
  }
  remote(tvs,family,source,host)
}
module.exports={clean,action,remote,sony}
if(require.main===module)main().catch(e=>{console.error(e.code==='ERR_ASSERTION'?e.message:'Could not read settings or reach Sony. Check TV power, pairing and Wi-Fi.');process.exitCode=1})
