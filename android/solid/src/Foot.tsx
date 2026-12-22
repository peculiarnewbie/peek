// The foot of the list of machines, as the app rather than the site has it.
import { setUpdatesOpen } from "./updates";

export const Foot = () => (
  <div class="foot">
    <p class="hint small">The list of machines and their keys stay in this app.</p>
    <button class="tb au-open" onClick={() => setUpdatesOpen(true)}>App updates</button>
  </div>
);
