/**
 * `src/config/validate.ts`: the pre-deploy config check.
 *
 * It has to be useful in exactly two situations and never lie in either: a
 * config that would boot says so, and one that would not prints the loader's own
 * message and exits 1. It must never print a secret value.
 *
 * Run with: bun run src/config/validate.test.ts
 */

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}\n    ${(err as Error).message}`);
    failed++;
  }
}

function assert(c: boolean, m: string) {
  if (!c) throw new Error(m);
}

const SCRIPT = join(import.meta.dir, "validate.ts");

function run(configPath: string, secretsDir: string): { code: number; out: string; err: string } {
  const proc = Bun.spawnSync({
    cmd: [process.execPath, "run", SCRIPT, configPath],
    env: { ...process.env, MDF_SECRETS_DIR: secretsDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode ?? -1,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  };
}

function fixture(config: Record<string, unknown>, secrets: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mdf-validate-"));
  const content = join(dir, "content");
  mkdirSync(content);
  writeFileSync(join(content, "index.md"), "# Hi\n");
  const secretsDir = join(dir, "secrets");
  mkdirSync(secretsDir);
  for (const [name, value] of Object.entries(secrets)) {
    writeFileSync(join(secretsDir, name), value);
  }
  const configPath = join(dir, "mdf.yaml");
  writeFileSync(
    configPath,
    yaml.dump({
      site: { url: "https://example.com", name: "Test" },
      content: { dir: content },
      token_store: "memory",
      ...config,
    })
  );
  return { configPath, secretsDir };
}

console.log("mdf-server config validate tool");
console.log("--------------------------------------------------");

await test("a valid config reports the sections and rails it would serve", () => {
  const { configPath, secretsDir } = fixture({
    pricing: {
      default: { rails: [{ scheme: "exact", network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", amount: "1000" }] },
      sections: { "/docs/**": { rails: [] } },
    },
    facilitator: { legs: ["http://facilitator.example"] },
  }, { wallet_address: "0x1111111111111111111111111111111111111111" });
  const result = run(configPath, secretsDir);
  assert(result.code === 0, `exit 0, got ${result.code}: ${result.err}`);
  assert(result.out.includes("config ok"), `verdict: ${result.out}`);
  assert(result.out.includes("lnbtc: disabled"), "names the rail state");
  assert(result.out.includes("1 priced section(s)"), "counts sections");
});

await test("an invalid config prints the loader's message and exits 1", () => {
  const { configPath, secretsDir } = fixture({
    pricing: {
      default: { rails: [{ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "1000" }] },
    },
  });
  const result = run(configPath, secretsDir);
  assert(result.code === 1, `exit 1, got ${result.code}`);
  assert(/wallet_address/.test(result.err), `the real reason is shown: ${result.err}`);
});

await test("an out-of-range mint timeout is refused with the path named", () => {
  const { configPath, secretsDir } = fixture({
    lightning: { enabled: true, nwc: { mint_timeout_ms: 5 } },
  });
  const result = run(configPath, secretsDir);
  assert(result.code === 1, "refused");
  assert(result.err.includes("lightning.nwc.mint_timeout_ms"), `names the key: ${result.err}`);
});

await test("secret values never reach stdout or stderr", () => {
  const secret =
    "nostr+walletconnect://" + "ab".repeat(32) + "?relay=wss%3A%2F%2Frelay.example&secret=" + "cd".repeat(32);
  const { configPath, secretsDir } = fixture(
    {
      pricing: {
        default: { rails: [{ scheme: "exact", network: "lnbtc:000000000019d6689c085ae165831e93", asset: "BTC", amount: "1000" }] },
      },
      lightning: { enabled: true, node_pubkey: "02" + "ab".repeat(32) },
      valkey: { url: "redis://127.0.0.1:6379" },
    },
    { nwc_uri: secret }
  );
  const result = run(configPath, secretsDir);
  assert(!result.out.includes("cd".repeat(32)), "no secret in stdout");
  assert(!result.err.includes("cd".repeat(32)), "no secret in stderr");
  assert(result.code === 0, `valid config: ${result.err}`);
});

console.log("--------------------------------------------------");
console.log(`${passed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
