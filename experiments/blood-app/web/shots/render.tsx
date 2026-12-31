import { render } from '@solidjs/web'
import { MachinesPage } from './src/components/Devices'
import { Welcome } from './src/components/Welcome'
import { Toolbar } from './src/components/Toolbar'
import { IconSprite } from './src/components/Icons'
import { Message, BlockedNote, SleepCard, PairPrompt } from './src/components/Overlays'
import { Keyboard } from './src/components/Keyboard'
import { Stats } from './src/components/Stats'
import { openSettingsAt } from './src/components/Settings'
import { setMessage, setLive, setDesktopReady, setSleeping, setBlocked, setKbdOpen, setKeysMenu, setStatsMode } from './src/state'
import { setPath, setReach } from './src/hosted'
import { setPairing, setHostName } from './src/pair-here'
import { ProviderPage } from './src/components/Frame'
import { machinePicker } from './src/components/MachinePicker'
import { QrScan } from './src/components/QrScan'
import './src/styles.css'
const page = location.hash.slice(1)
const desk = ['desktop','live','sleep','blocked','dock','keys','stats'].includes(page)
const provider=['provider','picker','approve'].includes(page)
if (page==='pair') { setPairing('needed'); setHostName('Desk') }
if (page==='scanner') Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:()=>new Promise(()=>{})}})
setPath(provider?'/screen/desk/files':desk?'/screen/desk':page==='plugins'?'/plugins':'/')
setReach(s=>{s.desk='up';s.laptop='down'})
if (page==='desktop') setMessage("Connecting to Desk…")
else if (desk) {
  setLive(true)
  setDesktopReady(true)
  setSleeping(page==='sleep')
  setBlocked(page==='blocked')
  setKbdOpen(page==='dock')
  setKeysMenu(page==='keys')
  if (page==='stats') setStatsMode('open')
}
render(()=> <><IconSprite/>{page==='pair'?<PairPrompt/>:provider?<ProviderPage/>:page==='welcome'?<Welcome/>:desk?
  <><Toolbar/><Message/><SleepCard/><BlockedNote/>{page==='dock'&&<Keyboard/>}{page==='stats'&&<Stats/>}</>:
  <MachinesPage plugins={page==='plugins'}/>}{page==='scanner'&&<QrScan onClose={()=>{}} onLink={()=>{}}/>}</>, document.querySelector('#root')!)
if (['stream','keyboard','general','toolbar','machines-settings','plugins-settings'].includes(page))
  setTimeout(()=>openSettingsAt(page.split('-')[0] as Parameters<typeof openSettingsAt>[0]),20)

if (page==='picker' || page==='approve') {
  const source={name:'Desk',host:'desk.home.ts.net'}, machine={name:'Laptop',host:'laptop.home.ts.net'}
  const operation={contract:'peek.test.v1',name:'echo',label:'Echo',effect:'read'}
  const request={source,provider:'files',operation,signal:new AbortController().signal}
  const destination={machine,operation}
  if (page==='picker') void machinePicker.choose(request,[{machine,check:Promise.resolve({destination})}])
  else void machinePicker.approve(request,destination,'echoed')
}
