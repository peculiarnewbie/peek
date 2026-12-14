// The app's pages, as the site's routes load them: in the browser only.
import { onSettled } from 'solid-js';
import { MachinesPage, pairFromUrl } from '../src/components/Devices';
import { HostedScreen } from '../src/components/HostedScreen';
import { launcherPath, machines, navigate, screenPath } from '../src/hosted';

// An early tap takes priority over the app icon's shortcut.
export function launchHome(id?: string) {
  const machine = id && machines().find(m => m.id === id);
  const to = machine ? screenPath(machine) : launcherPath(location.search);
  if (to === '/') return false;
  navigate(to, !machine);
  return true;
}

export const Home = () => <MachinesPage />;
export const PluginsPage = () => <MachinesPage plugins />;

export function PairPage() {
  onSettled(() => pairFromUrl());
  return <MachinesPage />;
}

export const ScreenPage = HostedScreen;
