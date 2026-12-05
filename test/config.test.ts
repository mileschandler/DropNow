import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { initConfig, loadConfig } from "../src/config.js";

const tempDir = () => mkdtemp(join(tmpdir(), "dropnow-config-"));

describe("config", () => {
  it("explains how to create a config when none exists", async () => {
    const path = join(await tempDir(), "dropnow.config.json");
    await expect(loadConfig(path)).rejects.toThrow(/dropnow init/);
  });

  it("init writes the example config, which loads", async () => {
    const path = join(await tempDir(), "dropnow.config.json");
    await initConfig(path);
    const cfg = await loadConfig(path);
    expect(cfg.environment).toBe("sandbox");
    expect(cfg.store.type).toBe("postgres");
  });

  it("init never overwrites an existing config", async () => {
    const path = join(await tempDir(), "dropnow.config.json");
    await writeFile(path, "mine");
    await expect(initConfig(path)).rejects.toThrow(/already exists/);
    expect(await readFile(path, "utf8")).toBe("mine");
  });

  it("reports invalid JSON plainly", async () => {
    const path = join(await tempDir(), "dropnow.config.json");
    await writeFile(path, "{ not json");
    await expect(loadConfig(path)).rejects.toThrow(/not valid JSON/);
  });
});
