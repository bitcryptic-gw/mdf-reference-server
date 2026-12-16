/**
 * Validate a config file with the same loader the server uses, and say so.
 *
 * The loader is the gate, so "will this config start?" should be answerable
 * without starting a server: recreating a container to discover a typo means a
 * rolling window with the wrong config, and on the demo that also means a fresh
 * NWC connection being exercised by a broken process.
 *
 *   bun run src/config/validate.ts [path/to/mdf.yaml]
 *
 * Honours `MDF_CONFIG` and `MDF_SECRETS_DIR`, exactly like the server. It reads
 * secrets because the loader's cross-field checks need them (a priced eip155
 * rail must have a wallet); it prints no secret value, only the verdict.
 *
 * Exit 0 when the config would boot, 1 with the loader's own message when not.
 */

import { loadConfig } from "./loader.ts";

const path = process.argv[2] ?? process.env.MDF_CONFIG ?? "./mdf.yaml";

try {
  const loaded = loadConfig(path);
  const sections = Object.keys(loaded.config.pricing.sections ?? {}).length;
  const rails = [
    ...loaded.config.pricing.default.rails,
    ...Object.values(loaded.config.pricing.sections ?? {}).flatMap((entry) => entry.rails),
  ];
  const networks = [...new Set(rails.map((rail) => rail.network))].sort();
  console.log(
    [
      `config ok: ${path}`,
      `${sections} priced section(s)`,
      `rails: ${networks.join(", ") || "none"}`,
      `lnbtc: ${loaded.lnbtc ? `enabled (${loaded.lnbtc.network})` : "disabled"}`,
      `token store: ${loaded.tokenStoreBackend}`,
    ].join(" · ")
  );
  process.exit(0);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
