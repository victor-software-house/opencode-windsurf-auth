/**
 * Windsurf Credential Discovery Module
 * 
 * Automatically discovers credentials from the running Windsurf language server:
 * - CSRF token from process arguments
 * - Port from process arguments (extension_server_port + 2)
 * - API key from VSCode state database (~/Library/Application Support/Windsurf/User/globalStorage/state.vscdb)
 * - Version from process arguments
 */

import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// ============================================================================
// Types
// ============================================================================

export interface WindsurfCredentials {
  /** CSRF token for authenticating with local language server */
  csrfToken: string;
  /** Port where the language server is listening */
  port: number;
  /** Codeium API key */
  apiKey: string;
  /** Windsurf version string */
  version: string;
}

export enum WindsurfErrorCode {
  NOT_RUNNING = 'NOT_RUNNING',
  CSRF_MISSING = 'CSRF_MISSING',
  API_KEY_MISSING = 'API_KEY_MISSING',
  CONNECTION_FAILED = 'CONNECTION_FAILED',
  AUTH_FAILED = 'AUTH_FAILED',
  STREAM_ERROR = 'STREAM_ERROR',
}

export class WindsurfError extends Error {
  code: WindsurfErrorCode;
  details?: unknown;

  constructor(message: string, code: WindsurfErrorCode, details?: unknown) {
    super(message);
    this.name = 'WindsurfError';
    this.code = code;
    this.details = details;
  }
}

// ============================================================================
// Config Paths
// ============================================================================

// Paths for API key discovery
const VSCODE_STATE_PATHS = {
  darwin: path.join(os.homedir(), 'Library/Application Support/Windsurf/User/globalStorage/state.vscdb'),
  linux: path.join(os.homedir(), '.config/Windsurf/User/globalStorage/state.vscdb'),
  win32: path.join(os.homedir(), 'AppData/Roaming/Windsurf/User/globalStorage/state.vscdb'),
} as const;

// Legacy config path (fallback)
const LEGACY_CONFIG_PATH = path.join(os.homedir(), '.codeium', 'config.json');

// Platform-specific process names
const LANGUAGE_SERVER_PATTERNS = {
  darwin: 'language_server_macos',
  linux: 'language_server_linux',
  win32: 'language_server_windows',
} as const;

// ============================================================================
// Process Discovery
// ============================================================================

/**
 * Get the language server process pattern for the current platform
 */
function getLanguageServerPattern(): string {
  const platform = process.platform as keyof typeof LANGUAGE_SERVER_PATTERNS;
  return LANGUAGE_SERVER_PATTERNS[platform] || 'language_server';
}

/**
 * Get process listing for language server
 */
function getLanguageServerProcess(): string | null {
  const pattern = getLanguageServerPattern();
  
  try {
    if (process.platform === 'win32') {
      // Windows: use WMIC
      const output = execSync(
        `wmic process where "name like '%${pattern}%'" get CommandLine /format:list`,
        { encoding: 'utf8', timeout: 5000 }
      );
      return output;
    } else {
      // Unix-like: use ps
      const output = execSync(
        `ps aux | grep ${pattern}`,
        { encoding: 'utf8', timeout: 5000 }
      );
      return output;
    }
  } catch {
    return null;
  }
}

/**
 * Parse a single language server process line into PID, CSRF, ext port, version
 */
function parseProcessLine(line: string): { pid: string; csrf: string; extPort: number; version: string } | null {
  const pidMatch = line.match(/^\s*\S+\s+(\d+)/);
  const csrfMatch = line.match(/--csrf_token\s+([a-f0-9-]+)/);
  const portMatch = line.match(/--extension_server_port\s+(\d+)/);
  const versionMatch = line.match(/--windsurf_version\s+([^\s]+)/);
  if (!pidMatch || !csrfMatch || !portMatch) return null;
  return {
    pid: pidMatch[1],
    csrf: csrfMatch[1],
    extPort: parseInt(portMatch[1], 10),
    version: versionMatch?.[1]?.split('+')[0] || '1.13.104',
  };
}

/**
 * Resolve the gRPC listening port for a given PID + extension_server_port
 */
function resolvePort(pid: string, extPort: number): number {
  if (process.platform !== 'win32') {
    try {
      const lsof = execSync(
        `lsof -a -p ${pid} -i -P -n 2>/dev/null | grep LISTEN`,
        { encoding: 'utf8', timeout: 15000 }
      );
      const portMatches = lsof.matchAll(/:(\d+)\s+\(LISTEN\)/g);
      const ports = Array.from(portMatches).map(m => parseInt(m[1], 10));
      const candidates = ports.filter(p => p > extPort).sort((a, b) => a - b);
      if (candidates.length > 0) return candidates[0];
      if (ports.length > 0) return ports[0];
    } catch {
      // Fall through
    }
  }
  return extPort + 3;
}

/**
 * Extract CSRF token from running Windsurf language server process
 */
export function getCSRFToken(): string {
  const processInfo = getLanguageServerProcess();
  if (!processInfo) {
    throw new WindsurfError(
      'Windsurf language server not found. Is Windsurf running?',
      WindsurfErrorCode.NOT_RUNNING
    );
  }
  const match = processInfo.match(/--csrf_token\s+([a-f0-9-]+)/);
  if (match?.[1]) return match[1];
  throw new WindsurfError(
    'CSRF token not found in Windsurf process. Is Windsurf running?',
    WindsurfErrorCode.CSRF_MISSING
  );
}

/**
 * Get the language server gRPC port dynamically using lsof
 */
export function getPort(): number {
  const processInfo = getLanguageServerProcess();
  if (!processInfo) {
    throw new WindsurfError(
      'Windsurf language server not found. Is Windsurf running?',
      WindsurfErrorCode.NOT_RUNNING
    );
  }
  const pidMatch = processInfo.match(/^\s*\S+\s+(\d+)/);
  const pid = pidMatch ? pidMatch[1] : null;
  const portMatch = processInfo.match(/--extension_server_port\s+(\d+)/);
  const extPort = portMatch ? parseInt(portMatch[1], 10) : null;
  if (pid && extPort) return resolvePort(pid, extPort);
  if (extPort) return extPort + 3;
  throw new WindsurfError(
    'Windsurf language server port not found. Is Windsurf running?',
    WindsurfErrorCode.NOT_RUNNING
  );
}

/**
 * Read API key from VSCode state database (windsurfAuthStatus)
 * 
 * The API key is stored in the SQLite database at:
 * ~/Library/Application Support/Windsurf/User/globalStorage/state.vscdb
 * 
 * It's stored in the 'windsurfAuthStatus' key as JSON containing apiKey.
 */
export function getApiKey(): string {
  const platform = process.platform as keyof typeof VSCODE_STATE_PATHS;
  const statePath = VSCODE_STATE_PATHS[platform];
  
  if (!statePath) {
    throw new WindsurfError(
      `Unsupported platform: ${process.platform}`,
      WindsurfErrorCode.API_KEY_MISSING
    );
  }
  
  // Try to get API key from VSCode state database
  if (fs.existsSync(statePath)) {
    try {
      const result = execSync(
        `sqlite3 "${statePath}" "SELECT value FROM ItemTable WHERE key = 'windsurfAuthStatus';"`,
        { encoding: 'utf8', timeout: 5000 }
      ).trim();
      
      if (result) {
        const parsed = JSON.parse(result);
        if (parsed.apiKey) {
          return parsed.apiKey;
        }
      }
    } catch (error) {
      // Fall through to legacy config
    }
  }
  
  // Try legacy config file
  if (fs.existsSync(LEGACY_CONFIG_PATH)) {
    try {
      const config = fs.readFileSync(LEGACY_CONFIG_PATH, 'utf8');
      const parsed = JSON.parse(config);
      if (parsed.apiKey) {
        return parsed.apiKey;
      }
    } catch {
      // Fall through
    }
  }
  
  throw new WindsurfError(
    'API key not found. Please login to Windsurf first.',
    WindsurfErrorCode.API_KEY_MISSING
  );
}

/**
 * Get Windsurf version from process arguments
 */
export function getWindsurfVersion(): string {
  const processInfo = getLanguageServerProcess();
  
  if (processInfo) {
    const match = processInfo.match(/--windsurf_version\s+([^\s]+)/);
    if (match) {
      // Extract just the version number (before + if present)
      const version = match[1].split('+')[0];
      return version;
    }
  }
  
  // Default fallback version
  return '1.13.104';
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Get all credentials needed to communicate with Windsurf.
 * Parses a single process line atomically to avoid CSRF/port mismatches
 * when multiple Windsurf windows are open.
 */
export function getCredentials(): WindsurfCredentials {
  const processInfo = getLanguageServerProcess();
  if (!processInfo) {
    throw new WindsurfError(
      'Windsurf language server not found. Is Windsurf running?',
      WindsurfErrorCode.NOT_RUNNING
    );
  }

  const lines = processInfo.split('\n').filter(l => l.includes('--csrf_token'));
  let parsed: ReturnType<typeof parseProcessLine> = null;
  for (const line of lines) {
    parsed = parseProcessLine(line);
    if (parsed) break;
  }

  if (!parsed) {
    throw new WindsurfError(
      'Could not parse Windsurf process info',
      WindsurfErrorCode.CSRF_MISSING
    );
  }

  return {
    csrfToken: parsed.csrf,
    port: resolvePort(parsed.pid, parsed.extPort),
    apiKey: getApiKey(),
    version: parsed.version,
  };
}

/**
 * Check if Windsurf is running and accessible
 */
export function isWindsurfRunning(): boolean {
  try {
    getCSRFToken();
    getPort();
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if Windsurf is installed (app exists)
 */
export function isWindsurfInstalled(): boolean {
  if (process.platform === 'darwin') {
    return fs.existsSync('/Applications/Windsurf.app');
  } else if (process.platform === 'linux') {
    return (
      fs.existsSync('/usr/share/windsurf') ||
      fs.existsSync(path.join(os.homedir(), '.local/share/windsurf'))
    );
  } else if (process.platform === 'win32') {
    return (
      fs.existsSync('C:\\Program Files\\Windsurf') ||
      fs.existsSync(path.join(os.homedir(), 'AppData\\Local\\Programs\\Windsurf'))
    );
  }
  return false;
}

/**
 * Validate credentials structure
 */
export function validateCredentials(credentials: Partial<WindsurfCredentials>): credentials is WindsurfCredentials {
  return (
    typeof credentials.csrfToken === 'string' &&
    credentials.csrfToken.length > 0 &&
    typeof credentials.port === 'number' &&
    credentials.port > 0 &&
    typeof credentials.apiKey === 'string' &&
    credentials.apiKey.length > 0 &&
    typeof credentials.version === 'string'
  );
}
