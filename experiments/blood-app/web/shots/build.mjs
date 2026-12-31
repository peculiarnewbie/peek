import {build} from "vite";
import solid from "@solidjs/vite-plugin";
import {viteSingleFile} from "vite-plugin-singlefile";
await build({mode:"hosted",configFile:false,plugins:[solid(),viteSingleFile()],build:{minify:false}});
