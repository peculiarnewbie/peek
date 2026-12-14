// `/`: the machines paired with this browser, or, with none, what peek is
// and how to start. The page is built with the introduction and the form for
// adding a machine, and loads no code of its own until it needs it: at once
// in a browser with machines paired, for the list; in any other, only when
// someone starts adding one (site/home-loader.js, put in by vite.config.ts).
import { createFileRoute } from '@tanstack/solid-router';
import { createSignal, lazy, onSettled, Show } from 'solid-js';
import { Welcome } from '../../../src/components/Welcome';
import { pageHead, SITE } from '../../seo';

const DESCRIPTION = 'peek is a small, fast remote desktop for your own Windows and Linux machines, used from any ' +
  'browser over Tailscale and tailored for short sessions. Free and open source.';

/** What search engines are told about peek, besides the page itself. */
const SOFTWARE = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: 'peek',
  description: DESCRIPTION,
  url: `${SITE}/`,
  applicationCategory: 'UtilitiesApplication',
  applicationSubCategory: 'Remote desktop',
  operatingSystem: 'Windows, Linux',
  license: 'https://opensource.org/licenses/MIT',
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  downloadUrl: 'https://www.npmjs.com/package/@peculiarnewbie/peek',
  sameAs: ['https://github.com/peculiarnewbie/peek', 'https://www.npmjs.com/package/@peculiarnewbie/peek'],
  image: `${SITE}/og.png`,
};

const Machines = lazy(() => import('../../app'), { export: 'Home' });

export const Route = createFileRoute('/_app/')({
  head: () => ({
    ...pageHead({
      path: '/', title: 'peek: a small, fast remote desktop', description: DESCRIPTION,
      preview: 'A small, fast remote desktop, tailored for short sessions.',
    }),
    scripts: [{ type: 'application/ld+json', children: JSON.stringify(SOFTWARE) }],
  }),
  component: HomePage,
});

// The prerendered home loader leaves its launch intent on the welcome it
// belongs to. Null means unpaired, undefined a subsequent visit or dev.
type Start = { id?: string; tap?: Promise<void>; fail(): void };

function HomePage() {
  const [ready, setReady] = createSignal(false);
  onSettled(() => {
    const main = document.querySelector<HTMLElement & { peekHome?: Start | null }>('#devices.static');
    const start = main?.peekHome;
    if (start === null) return;
    if (!start) {
      try { if ((localStorage.getItem('peek-machines') ?? '[]').length <= 2) return; } catch { return; }
    }
    // Keep the original links live until the app can replace them. A tap
    // already in progress goes straight to its screen, without probing a
    // list the user has already left.
    void Machines.preload().then(async app => {
      if (start?.tap) await start.tap;
      if (main?.isConnected && !app.launchHome(start?.id)) setReady(true);
    }, error => {
      if (start) start.fail();
      else throw error;
    });
  });
  return <Show when={ready()} fallback={<Welcome />}><Machines /></Show>;
}
