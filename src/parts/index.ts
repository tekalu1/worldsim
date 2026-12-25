// CLI・Studio・MCP が使う部品の一式。新しいアプリの部品は、ここに 1 行足す。
import { createParts, type WorldParts } from "../core/parts.ts";
import { appKind } from "./app.ts";
import { registerBasics } from "./basic.ts";
import { registerPleiad } from "./pleiad.ts";

export function defaultParts(): WorldParts {
  return registerPleiad(registerBasics(createParts()).service(appKind));
}
