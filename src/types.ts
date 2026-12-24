import type { AccountRegistry } from './account-registry';
import type { PlanId } from './config/plans';
import type { StreamRoom } from './room';

export interface Env {
  STREAM_ROOM: DurableObjectNamespace<StreamRoom>;
  ACCOUNT_REGISTRY: DurableObjectNamespace<AccountRegistry>;
  MEDIA_BUCKET?: R2Bucket;
  ASSETS: Fetcher;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
  CHECKOUT_URL_MONTHLY?: string;
  CHECKOUT_URL_YEARLY?: string;
  BILLING_WEBHOOK_SECRET?: string;
  PADDLE_CLIENT_TOKEN?: string;
  PADDLE_PRICE_MONTHLY?: string;
  PADDLE_PRICE_YEARLY?: string;
  PADDLE_WEBHOOK_SECRET?: string;
  PADDLE_ENV?: string;
  /** Optional, with subscription.write: cancels the subscription in Paddle after a full refund. */
  PADDLE_API_KEY?: string;
  VIP_EMAILS?: string;
  FOUNDER_EMAILS?: string;
}

/** Internal header the Worker sets with the signed-session user id before calling a room. Never trusted from clients. */
export const SESSION_UID_HEADER = 'X-Session-Uid';

export interface UserProfile {
  id: string;
  googleId: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  plan: PlanId;
  trialEndsAt: number | null;
  trialUsed: boolean;
  billingManageUrl?: string | null;
  billingCancelUrl?: string | null;
  createdAt: number;
}

export interface UserRoomSummary {
  id: string;
  title: string;
  adminToken: string;
  createdAt: number;
}

export type Role = 'admin' | 'mod' | 'overlay';
export type ModLevel = 'modbeginner' | 'modmedium' | 'modexpert';
export type MediaKind = 'image' | 'video' | 'audio' | 'text' | 'drawing' | 'youtube' | 'widget';

export interface ModEntry {
  email: string;
  level: ModLevel;
}

export interface RoomTokens {
  adminToken: string;
  modToken: string;
  modCode: string;
  overlayToken: string;
  /** Rotatable admin link for OBS browser docks (they don't share the Google session). */
  dockToken?: string;
}

/** How a client got in: owner session, OBS dock link, legacy room without owner, or a mod/overlay token. */
export type AuthVia = 'owner' | 'dock' | 'legacy' | 'token';

export type ChatPlatform = 'twitch' | 'youtube';
export type ChatStyle = 'cards' | 'minimal' | 'ticker' | 'bubble' | 'neon' | 'glass';
export type ChatPosition = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right' | 'bottom-bar';

export interface ChatWidgetConfig {
  enabled: boolean;
  platform: ChatPlatform;
  channel: string;
  style: ChatStyle;
  position: ChatPosition;
  maxMessages: number; // 1..15
  activeSeconds: number; // 0 = always visible, 3..120 = fade out after inactivity
}

export interface RoomSettings {
  allowModsLive: boolean;
  mutedAll: boolean;
  defaultDurationSec: number; // 0 = stay until removed
  chat?: ChatWidgetConfig;
}

export interface RoomMeta {
  roomId: string;
  title: string;
  ownerUserId?: string;
  ownerEmail?: string;
  createdAt: number;
  tokens: RoomTokens;
}

export interface TrayItem {
  id: string;
  kind: MediaKind;
  name: string;
  sender: string;
  createdAt: number;
  url?: string;
  r2Key?: string;
  mimeType?: string;
  text?: string;
  textColor?: string;
  bgColor?: string;
  fontSize?: number;
  aspectRatio?: number;
  // Drawings (pen on the board): points as x,y pairs 0..1000 inside the item box
  points?: number[];
  strokeColor?: string;
  strokeWidth?: number; // % of the stage width
  // YouTube by link (played by YouTube's embedded player in OBS, nothing stored)
  videoId?: string;
  startSec?: number;
  // Sandboxed visual code widget (HTML/CSS/SVG/JS isolated inside sandbox="allow-scripts" iframe)
  code?: string;
}

export interface StageItem extends TrayItem {
  x: number; // percentage 0..100 of 1920x1080
  y: number; // percentage 0..100
  width: number; // percentage 0..100
  height: number; // percentage 0..100
  rotation: number; // degrees
  flipX?: boolean; // mirrored horizontally
  zIndex: number;
  opacity: number; // 0..1
  volume: number; // 0..1
  muted: boolean;
  loop: boolean;
  expiresAt?: number | null;
  // YouTube playback: position = playOffset + (playing ? seconds since playStartedAt : 0)
  playing?: boolean;
  playOffset?: number;
  playStartedAt?: number;
}

export interface PresenceInfo {
  admins: number;
  mods: number;
  overlays: number;
  // OBS overlays running a page older than OVERLAY_VERSION (they can't draw newer item kinds)
  overlaysOutdated?: number;
}

export interface ScheduledAlert {
  id: string;
  title: string;
  message: string;
  accentColor: string;
  durationSec: number;
  triggerAt: number;
  createdAt: number;
}

export interface WsAttachment {
  clientId: string;
  role: Role;
  name: string;
  email?: string;
  modLevel?: ModLevel;
  via?: AuthVia;
  overlayVersion?: number;
}
