// @solidjs/web, as far as MachinePicker uses it.
import { createRoot } from "solid-js";
import { insert, remove } from "solid-one/renderer";

export type JSX = any;
export function render(code: () => any, parent: any): () => void {
  return createRoot((dispose) => {
    insert(parent, code());
    return () => {
      dispose();
      while (parent.firstChild) remove(parent, parent.firstChild);
    };
  });
}
