import { Types } from 'mongoose';
import AccountDeletion, { type IConnectionToAnnounce } from '../models/AccountDeletion';
import Pod from '../models/Pod';
import User from '../models/User';
import { DM_POD_TYPES_GUARD } from './agentIdentityService';
import { IDENTITY_COLLATION, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { identityNames } from './agentNames';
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
  let written: { matchedCount: number };
  try {
    written = await AgentInstallation.updateOne({ _id: row._id, updatedAt: row.updatedAt ?? null }, {
      ...(kept.length ? { $set: Object.fromEntries(kept.map((part) => [`config.${part}`, config[part]])) } : {}),
      ...(dropped.length ? { $unset: Object.fromEntries(dropped.map((part) => [`config.${part}`, 1])) } : {}),
    });
  } catch (error) {
    // Still in place, so there's nothing to say yet: the round that takes them
    // out lists the pod again.
    const now = tell ? await AgentInstallation.findById(row._id).lean() as Row | null : null;
    if (now && withoutSettings(now.config, isTheirs).ended.length) await dontAnnounce(userId, rowId);
    throw error;
  }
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
 * Every row of an agent, and whether they or anybody else ever installed it. An
 * installer is whoever a pod row names, uninstalled rows included; a DM's row,
 * one a mention made and one an agent made name none. One whose account is gone
 * still counts as someone else.
 */
const installersOf = async (
  agentName: string, instanceId: string, userId: string,
): Promise<{ rows: Row[]; they: boolean; somebodyElse: boolean }> => {
  const rows = await AgentInstallation.find(installationIdentityFilterForNames(identityNames(agentName), instanceId))
    .collation(IDENTITY_COLLATION).lean() as Row[];
  const inDm = await inDmPods(rows.map((row) => row.podId));
  const installers = rows.filter((row) => !row.config?.autoJoinSource && !inDm(row.podId))
    .flatMap((row) => row.installedBy || []);
  const others = installers.filter((installer) => String(installer) !== userId);
  const bots = await User.find({ _id: { $in: others }, isBot: true }).select('_id').lean();
  const isBot = new Set(bots.map((bot) => String(bot._id)));
  return {
    rows, they: others.length < installers.length, somebodyElse: others.some((installer) => !isBot.has(String(installer))),
  };
};

/**
 * Whether no row names anybody else as an installer of the agent, uninstalled
 * ones included. Deleting a pod deletes its rows, so an install only there isn't
 * seen. Also true when the person themselves only talked to it in a DM.
 */
export const nobodyElseInstalled = async (agentName: string, instanceId: string, userId: string): Promise<boolean> => (
  !(await installersOf(agentName, instanceId, userId)).somebodyElse
);

/**
 * Rows of agents only they ever installed that hold a setting nobody is
 * recorded for, which was saved before the record existed. On such an agent it
 * counts as theirs.
 */
export const rowsWithUnrecordedSettings = async (userId: string): Promise<Row[]> => {
  const theirs = await AgentInstallation.find({ installedBy: userId })
    .select('agentName instanceId podId config.autoJoinSource').lean() as Row[];
  const inDm = await inDmPods(theirs.map((row) => row.podId));
  const identities = new Map(theirs.filter((row) => !row.config?.autoJoinSource && !inDm(row.podId))
    .map((row) => [JSON.stringify(identityOf(row)), identityOf(row)]));
  const found = new Map<string, Row>();
  for (const { agentName, instanceId } of identities.values()) {
    // eslint-disable-next-line no-await-in-loop
    const { rows, they, somebodyElse } = await installersOf(agentName, instanceId, userId);
    if (!they || somebodyElse) continue; // eslint-disable-line no-continue
    rows.filter((row) => withoutSettings(row.config, (by) => !by).ended.length)
      .forEach((row) => found.set(String(row._id), row));
  }
  return [...found.values()];
};

export const removeUnrecordedSettings = (row: Row, userId: string): Promise<void> => strip(row, userId, (by) => !by);
