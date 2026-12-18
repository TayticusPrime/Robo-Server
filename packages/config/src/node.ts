// Node-only entry: reads config files from disk.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { RoboServerConfig } from './types.js';
import { ConfigError, parseConfig } from './validate.js';

export * from './index.js';

/** Environment variable that names a config file. */
export const CONFIG_ENV_VAR = 'ROBOSERVER_CONFIG';

/** File looked for in the working directory when no path is given. */
export const DEFAULT_CONFIG_FILE = 'roboserver.config.json';

export interface LoadConfigOptions {
  /** Explicit file path. Takes precedence over the environment variable. */
  path?: string;
  /** Directory for relative paths and the default file. Default: process.cwd(). */
  cwd?: string;
  /** Environment to read ROBOSERVER_CONFIG from. Default: process.env. */
  env?: Record<string, string | undefined>;
}

export interface LoadedConfig {
  config: RoboServerConfig;
  /** Absolute path of the file used, or null when no file was found. */
  path: string | null;
}

/** Read and validate one config file. Throws ConfigError if it is missing or invalid. */
export async function loadConfigFile(filePath: string): Promise<RoboServerConfig> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'file not found' : (err as Error).message;
    throw new ConfigError([{ path: '', message: reason }], filePath);
  }
  return parseConfig(text.replace(/^﻿/, ''), filePath);
}

/**
 * Find and load the config file:
 * 1. `options.path`, if given (must exist)
 * 2. the ROBOSERVER_CONFIG environment variable, if set (must exist)
 * 3. ./roboserver.config.json, if it exists
 * Otherwise returns an empty config, so every setting uses its default.
 */
export async function loadConfig(options: LoadConfigOptions = {}): Promise<LoadedConfig> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const explicit = options.path ?? env[CONFIG_ENV_VAR];

  if (explicit) {
    const resolved = path.resolve(cwd, explicit);
    return { config: await loadConfigFile(resolved), path: resolved };
  }

  const fallback = path.resolve(cwd, DEFAULT_CONFIG_FILE);
  try {
    return { config: await loadConfigFile(fallback), path: fallback };
  } catch (err) {
    if (err instanceof ConfigError && err.issues[0]?.message === 'file not found') return { config: {}, path: null };
    throw err;
  }
}
