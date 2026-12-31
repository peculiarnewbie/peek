import { render } from '@solidjs/web'
import { MachinesPage } from './src/components/Devices'
import { Welcome } from './src/components/Welcome'
import { Toolbar } from './src/components/Toolbar'
import { IconSprite } from './src/components/Icons'
import { Message, BlockedNote, SleepCard } from './src/components/Overlays'
import { Keyboard } from './src/components/Keyboard'
import { Stats } from './src/components/Stats'
import { openSettingsAt } from './src/components/Settings'
import { setMessage, setLive, setDesktopReady, setSleeping, setBlocked, setKbdOpen, setKeysMenu, setStatsMode } from './src/state'
import { setPath, setReach } from './src/hosted'
import './src/styles.css'
const page = location.hash.slice(1)
const desk = ['desktop','live','sleep','blocked','dock','keys','stats'].includes(page)
setPath(desk?'/screen/desk':page==='plugins'?'/plugins':'/')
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
render(()=> <><IconSprite/>{page==='welcome'?<Welcome/>:desk?
  <><Toolbar/><Message/><SleepCard/><BlockedNote/>{page==='dock'&&<Keyboard/>}{page==='stats'&&<Stats/>}</>:
  <MachinesPage plugins={page==='plugins'}/>}</>, document.querySelector('#root')!)
if (['stream','keyboard','general','toolbar','machines-settings','plugins-settings'].includes(page))
  setTimeout(()=>openSettingsAt(page.split('-')[0] as Parameters<typeof openSettingsAt>[0]),20)
