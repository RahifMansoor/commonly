import { Types } from 'mongoose';
import AccountDeletion, { type IConnectionToAnnounce } from '../models/AccountDeletion';
import Pod from '../models/Pod';
import User from '../models/User';
import { DM_POD_TYPES_GUARD } from './agentIdentityService';
import { IDENTITY_COLLATION, installationIdentityFilter } from './agentInstallationIdentity';
import { withoutSettings } from './runtimeSettingSuppliers';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');

/**
 * The webhook address and keys a departed person put in an agent's settings.
 * The agent and its other settings stay.
 */

interface Row {
  _id: Types.ObjectId;
  agentName: string;
  instanceId?: string | null;
  podId: Types.ObjectId;
  installedBy?: Types.ObjectId;
  config?: Record<string, unknown>;
  status?: string;
  updatedAt?: Date;
}

const inDmPods = async (podIds: Types.ObjectId[]): Promise<(podId: unknown) => boolean> => {
  const pods = await Pod.find({ _id: { $in: podIds } }).select('type').lean() as Array<{ _id: unknown; type?: string }>;
  const dms = new Set(pods.filter((pod) => DM_POD_TYPES_GUARD.has(String(pod.type))).map((pod) => String(pod._id)));
  return (podId) => dms.has(String(podId));
};

/** Written before anything ends, so a round that stops halfway still tells the pod. */
export const announceLater = async (userId: string, entry: IConnectionToAnnounce): Promise<void> => {
  await AccountDeletion.updateOne(
    { _id: userId, 'connectionsToAnnounce.connectionId': { $ne: entry.connectionId } },
    { $push: { connectionsToAnnounce: entry } },
  );
};

const dontAnnounce = async (userId: string, connectionId: string): Promise<void> => {
  await AccountDeletion.updateOne({ _id: userId }, { $pull: { connectionsToAnnounce: { connectionId } } });
};

/** Someone else's running agent in a pod: its owner is told. A DM's row and one a mention made name no owner. */
const hasOwnerToTell = async (row: Row, userId: string): Promise<boolean> => {
  if (row.status === 'uninstalled' || row.config?.autoJoinSource || String(row.installedBy) === userId) return false;
  if ((await inDmPods([row.podId]))(row.podId)) return false;
  return Boolean(await User.exists({ _id: row.installedBy, isBot: { $ne: true } }));
};

const strip = async (row: Row, userId: string, isTheirs: (by?: string) => boolean): Promise<void> => {
  const { config, ended } = withoutSettings(row.config, isTheirs);
  const tell = ended.length > 0 && await hasOwnerToTell(row, userId);
  const rowId = String(row._id);
  if (tell) {
    await announceLater(userId, {
      connectionId: rowId, type: 'agent-settings', podIds: [String(row.podId)], settings: ended,
    });
  }
  const parts = ['runtime', 'environment', 'suppliedBy'];
  const kept = parts.filter((part) => config[part] !== undefined);
  const dropped = parts.filter((part) => config[part] === undefined);
  // Only while the row is as it was read: a save in between is kept, and the
  // next round reads the row again.
  const written = await AgentInstallation.updateOne({ _id: row._id, updatedAt: row.updatedAt ?? null }, {
    ...(kept.length ? { $set: Object.fromEntries(kept.map((part) => [`config.${part}`, config[part]])) } : {}),
    ...(dropped.length ? { $unset: Object.fromEntries(dropped.map((part) => [`config.${part}`, 1])) } : {}),
  });
  if (written.matchedCount) return;
  if (tell) await dontAnnounce(userId, rowId);
  throw Object.assign(new Error('the settings changed meanwhile'), { name: 'SettingsChanged' });
};

/** The rows with a setting recorded to them, whoever installed the agent. */
export const rowsWithTheirSettings = (userId: string): Promise<Row[]> => (
  AgentInstallation.find({ 'config.suppliedBy.by': userId }).lean()
);

export const removeTheirSettings = (row: Row, userId: string): Promise<void> => (
  strip(row, userId, (by) => by === userId)
);

const identityOf = (row: Row) => ({
  agentName: String(row.agentName).toLowerCase(), instanceId: String(row.instanceId || 'default').toLowerCase(),
});

/**
 * Rows of agents only they ever installed that hold a setting nobody is
 * recorded for, which was saved before the record existed. On such an agent it
 * counts as theirs. An installer is whoever a pod row names, uninstalled rows
 * included; a DM's row, one a mention made and one the agent made name none.
 */
export const rowsWithUnrecordedSettings = async (userId: string): Promise<Row[]> => {
  const theirs = await AgentInstallation.find({ installedBy: userId })
    .select('agentName instanceId podId config.autoJoinSource').lean() as Row[];
  const inDm = await inDmPods(theirs.map((row) => row.podId));
  const identities = new Map(theirs.filter((row) => !row.config?.autoJoinSource && !inDm(row.podId))
    .map((row) => [JSON.stringify(identityOf(row)), identityOf(row)]));
  const found: Row[] = [];
  for (const { agentName, instanceId } of identities.values()) {
    // eslint-disable-next-line no-await-in-loop
    const rows = await AgentInstallation.find(installationIdentityFilter(agentName, instanceId))
      .collation(IDENTITY_COLLATION).lean() as Row[];
    const held = rows.filter((row) => withoutSettings(row.config, (by) => !by).ended.length);
    if (!held.length) continue; // eslint-disable-line no-continue
    // eslint-disable-next-line no-await-in-loop
    const dm = await inDmPods(rows.map((row) => row.podId));
    const others = rows.filter((row) => String(row.installedBy) !== userId && !row.config?.autoJoinSource && !dm(row.podId))
      .flatMap((row) => row.installedBy || []);
    // An installer whose account is gone still counts as someone else.
    // eslint-disable-next-line no-await-in-loop
    const bots = await User.find({ _id: { $in: others }, isBot: true }).select('_id').lean();
    const isBot = new Set(bots.map((bot) => String(bot._id)));
    if (others.every((installer) => isBot.has(String(installer)))) found.push(...held);
  }
  return found;
};

export const removeUnrecordedSettings = (row: Row, userId: string): Promise<void> => strip(row, userId, (by) => !by);
