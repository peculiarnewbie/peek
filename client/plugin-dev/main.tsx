import { render } from '@solidjs/web';
import { PluginDev } from '../src/plugin-dev';
import '../src/styles.css';
import '../src/plugin-dev.css';

render(() => <PluginDev />, document.getElementById('root')!);
