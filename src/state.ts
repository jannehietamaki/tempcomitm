/**
 * Device state manager for the Tempco/Purmo MITM proxy.
 *
 * Tracks device state from intercepted "device edit" payloads, persists
 * to disk as JSON, and provides helpers for building control payloads.
 */

import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { celsiusToRaw, rawToCelsius } from './temperature.js';

/** Plausible room temperature range; readings outside it are dropped. */
const AIR_MIN_C = -30;
const AIR_MAX_C = 60;
import { flag22ToMode, getTargetField } from './modes.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DeviceState {
  label: string;
  reported_label: string;
  zone_label: string;
  num_zone: string;
  mode_code: string;
  comfort: string;
  frost: string;
  eco: string;
  boost: string;
  manual: string;
  min_set: string;
  max_set: string;
  time_boost: string;
  flag22: string;
  power: string;
  heating_up: string;
  temperature_air: string;
  schedule: string;
  payload_template?: Record<string, string>;
  last_update: string;
}

/**
 * Zone number -> zone name, as reported by the controller itself via
 * `machine/zone/edit_all`.  The controller only sends this when the zone
 * list changes, so the table is persisted and survives restarts.
 */
export interface ZoneTable {
  [numZone: string]: string;
}

// ---------------------------------------------------------------------------
// Payload field mapping: numbered key -> DeviceState field name
// ---------------------------------------------------------------------------

const FIELD_MAP: Record<string, keyof DeviceState> = {
  '3': 'reported_label',
  '4': 'mode_code',
  '6': 'schedule',
  '7': 'comfort',
  '8': 'frost',
  '9': 'eco',
  '10': 'boost',
  '11': 'manual',
  '12': 'min_set',
  '13': 'max_set',
  '14': 'time_boost',
  '16': 'temperature_air',
  '22': 'flag22',
  '23': 'power',
  '33': 'heating_up',
};

/**
 * Resolve which zone a device belongs to.
 *
 * Key "4" of a device/edit payload holds the zone number, and the device ID
 * mirrors it: `C00N-xxx` is zone N (the `xxx` suffix is the pairing order).
 * Both sources have agreed on every payload observed, so the ID is a safe
 * fallback when the key is missing.
 */
function zoneOf(key4: string | undefined, deviceId: string): string {
  if (key4 !== undefined && key4 !== null && String(key4) !== '') {
    return String(key4);
  }
  const match = /^C(\d+)-/.exec(deviceId);
  return match ? String(parseInt(match[1], 10)) : '';
}

// ---------------------------------------------------------------------------
// StateManager
// ---------------------------------------------------------------------------

export interface StateManagerEvents {
  deviceUpdate: [deviceId: string, state: DeviceState];
}

export class StateManager extends EventEmitter {
  private readonly stateDir: string;
  private readonly devicesPath: string;
  private readonly zonesPath: string;

  private devices: Record<string, DeviceState> = {};
  private zones: ZoneTable = {};
  private pendingCommands = new Map<string, Record<string, string>>();

  constructor(stateDir: string) {
    super();
    this.stateDir = stateDir;
    this.devicesPath = join(stateDir, 'devices.json');
    this.zonesPath = join(stateDir, 'zones.json');
  }

  // -----------------------------------------------------------------------
  // Persistence
  // -----------------------------------------------------------------------

  /** Load state and the zone table from disk. Missing files are ignored. */
  load(): void {
    // Ensure state directory exists
    if (!existsSync(this.stateDir)) {
      mkdirSync(this.stateDir, { recursive: true });
    }

    // Load devices
    if (existsSync(this.devicesPath)) {
      try {
        const raw = readFileSync(this.devicesPath, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.devices = parsed as Record<string, DeviceState>;
        }
      } catch {
        // Corrupted file -- start fresh
        this.devices = {};
      }
    }

    // Load the last known zone table.  The controller only re-sends the zone
    // list when it changes, so without this a restart would leave every zone
    // nameless until the next rename.
    if (existsSync(this.zonesPath)) {
      try {
        const raw = readFileSync(this.zonesPath, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.zones = parsed as ZoneTable;
        }
      } catch {
        this.zones = {};
      }
    }
  }

  /** Atomically persist current device state to disk. */
  save(): void {
    this.writeAtomic(this.devicesPath, this.devices);
  }

  /** Atomically persist the zone table to disk. */
  saveZones(): void {
    this.writeAtomic(this.zonesPath, this.zones);
  }

  private writeAtomic(path: string, value: unknown): void {
    if (!existsSync(this.stateDir)) {
      mkdirSync(this.stateDir, { recursive: true });
    }

    const tmpPath = path + '.tmp';
    writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf-8');
    renameSync(tmpPath, path);
  }

  // -----------------------------------------------------------------------
  // Update from intercepted payload
  // -----------------------------------------------------------------------

  /**
   * Update device state from an intercepted "device edit" payload.
   *
   * The payload uses numbered string keys (see FIELD_MAP). Key "2" holds
   * the device ID; key "1" is an auth token and is ignored.
   *
   * @returns The device ID that was updated, or `null` if the payload
   *          was invalid (e.g. missing device ID).
   */
  updateFromDeviceEdit(payload: Record<string, string>): string | null {
    const deviceId = payload['2'];
    if (!deviceId) {
      return null;
    }

    // Get or initialise device state
    const existing: DeviceState = this.devices[deviceId] ?? this.emptyState();

    // Map numbered keys to named fields, merging non-null values
    for (const [key, field] of Object.entries(FIELD_MAP)) {
      const value = payload[key];
      if (value !== undefined && value !== null) {
        // A room reading outside -30..60 °C is a glitch (seen once: 100.2 °C
        // between 18.3 °C samples); keep the previous value instead.
        if (field === 'temperature_air') {
          const c = rawToCelsius(String(value));
          if (Number.isFinite(c) && (c < AIR_MIN_C || c > AIR_MAX_C)) {
            console.warn(`[state] ${deviceId}: ignoring implausible air temperature ${c}°C (raw ${value})`);
            continue;
          }
        }
        // All state values are stored as strings
        (existing as unknown as Record<string, unknown>)[field] = String(value);
      }
    }

    // Zone membership comes from the controller, not from local config:
    // key "4" carries the zone number, and it is mirrored in the device ID
    // (`C00N-xxx` -> zone N) which we fall back to if the key is absent.
    existing.num_zone = zoneOf(payload['4'], deviceId);
    existing.zone_label = this.zones[existing.num_zone] ?? '';

    // Derive the display label: prefer the zone name, fall back to the
    // radiator's own label (often a factory default like "Heating").
    existing.label = existing.zone_label || existing.reported_label;

    // Store the full payload as a template for future set-temperature calls
    existing.payload_template = { ...payload };

    existing.last_update = new Date().toISOString();

    this.devices[deviceId] = existing;
    this.save();

    const mode = flag22ToMode(existing.flag22);
    const targetField = getTargetField(existing.flag22);
    const targetRaw = (existing as unknown as Record<string, string>)[targetField] ?? '';
    console.log(`[state] update ${deviceId} target=${rawToCelsius(targetRaw)}°C (${mode}) air=${rawToCelsius(existing.temperature_air)}°C`);

    this.emit('deviceUpdate', deviceId, existing);

    return deviceId;
  }

  /**
   * Update the zone table from an intercepted "zone edit_all" payload — the
   * controller's own zone list, i.e. the names the user set in the app.
   *
   * The payload is `{"1": <token>, "data": [{"2": <num>, "3": <name>}, …]}`.
   * Devices already known are relabelled in place so a rename in the app
   * propagates without waiting for the next device report.
   *
   * @returns The device IDs whose label changed.
   */
  updateFromZoneEditAll(data: Array<Record<string, string>>): string[] {
    const next: ZoneTable = {};
    for (const zone of data) {
      const num = zone['2'];
      const name = zone['3'];
      if (num && name) next[String(num)] = String(name);
    }
    if (!Object.keys(next).length) return [];

    const unchanged =
      JSON.stringify(next) === JSON.stringify(this.zones);
    if (unchanged) return [];

    this.zones = next;
    this.saveZones();
    console.log(
      `[state] zones updated: ${Object.entries(next).map(([n, l]) => `${n}=${l}`).join(', ')}`,
    );

    // Re-label devices we already know about
    const relabelled: string[] = [];
    for (const [deviceId, device] of Object.entries(this.devices)) {
      const label = this.zones[device.num_zone] ?? '';
      if (label === device.zone_label) continue;
      device.zone_label = label;
      device.label = label || device.reported_label;
      relabelled.push(deviceId);
    }
    if (relabelled.length) {
      this.save();
      for (const deviceId of relabelled) {
        this.emit('deviceUpdate', deviceId, this.devices[deviceId]);
      }
    }
    return relabelled;
  }

  // -----------------------------------------------------------------------
  // Getters
  // -----------------------------------------------------------------------

  getZones(): ZoneTable {
    return this.zones;
  }

  getDevice(deviceId: string): DeviceState | undefined {
    return this.devices[deviceId];
  }

  getAllDevices(): Record<string, DeviceState> {
    return { ...this.devices };
  }

  /**
   * Queue a pending command for a device. The command payload matches the
   * format used in query/check code:"1" responses (keys 2, 7, 11, 14, 22, 15).
   */
  setPendingCommand(deviceId: string, command: Record<string, string>): void {
    this.pendingCommands.set(deviceId, command);
  }

  clearPending(deviceId: string): void {
    this.pendingCommands.delete(deviceId);
  }

  isPending(deviceId: string): boolean {
    return this.pendingCommands.has(deviceId);
  }

  getPendingCommand(deviceId: string): Record<string, string> | undefined {
    return this.pendingCommands.get(deviceId);
  }

  /**
   * Find a device by exact ID, label, zone_label, or prefix match.
   *
   * Search order:
   *  1. Exact device ID match
   *  2. Exact label / zone_label match (case-insensitive)
   *  3. Prefix match on device ID (case-insensitive)
   *  4. Substring match on label / zone_label (case-insensitive)
   */
  findDevice(query: string): { id: string; state: DeviceState } | undefined {
    if (!query) return undefined;

    // 1. Exact device ID
    if (this.devices[query]) {
      return { id: query, state: this.devices[query] };
    }

    const lowerQuery = query.toLowerCase();

    // 2. Exact label / zone_label match
    for (const [id, state] of Object.entries(this.devices)) {
      if (
        state.label.toLowerCase() === lowerQuery ||
        state.zone_label.toLowerCase() === lowerQuery ||
        state.reported_label.toLowerCase() === lowerQuery
      ) {
        return { id, state };
      }
    }

    // 3. Prefix match on device ID
    for (const [id, state] of Object.entries(this.devices)) {
      if (id.toLowerCase().startsWith(lowerQuery)) {
        return { id, state };
      }
    }

    // 4. Substring match on labels
    for (const [id, state] of Object.entries(this.devices)) {
      if (
        state.label.toLowerCase().includes(lowerQuery) ||
        state.zone_label.toLowerCase().includes(lowerQuery) ||
        state.reported_label.toLowerCase().includes(lowerQuery)
      ) {
        return { id, state };
      }
    }

    return undefined;
  }

  // -----------------------------------------------------------------------
  // Payload builders
  // -----------------------------------------------------------------------

  /**
   * Build a payload to set the manual/comfort temperature for a device.
   *
   * Uses the device's last captured `payload_template` as a base, updating
   * the comfort (key "7") and manual (key "11") temperature fields.
   *
   * @returns The payload record ready to send, or `null` if the device
   *          has no stored payload template.
   */
  buildSetTemperaturePayload(
    deviceId: string,
    celsius: number,
  ): Record<string, string> | null {
    const device = this.devices[deviceId];
    if (!device?.payload_template) {
      return null;
    }

    const raw = String(celsiusToRaw(celsius));
    const result = { ...device.payload_template };
    result['7'] = raw;   // comfort
    result['11'] = raw;  // manual
    return result;
  }

  /**
   * Build a payload to set the device mode (flag22).
   *
   * Keeps temperatures unchanged — only sets flag22 to the requested value.
   *
   * @returns The payload record ready to send, or `null` if the device
   *          has no stored payload template.
   */
  buildModePayload(
    deviceId: string,
    flag22: string,
  ): Record<string, string> | null {
    const device = this.devices[deviceId];
    if (!device?.payload_template) {
      return null;
    }

    const result = { ...device.payload_template };
    result['22'] = flag22;
    return result;
  }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  private emptyState(): DeviceState {
    return {
      label: '',
      reported_label: '',
      zone_label: '',
      num_zone: '',
      mode_code: '',
      comfort: '',
      frost: '',
      eco: '',
      boost: '',
      manual: '',
      min_set: '',
      max_set: '',
      time_boost: '',
      flag22: '',
      power: '',
      heating_up: '',
      temperature_air: '',
      schedule: '',
      last_update: '',
    };
  }
}
