/**
 * Robot-side enforcement of a session's rights on the peer-to-peer link. Peer links ask the guard
 * before delivering or sending anything; without security (or on the controller side) everything
 * is allowed. The controller side doesn't enforce: a modified controller could skip it, so only
 * the robot's checks count.
 */
import { requestTopic } from '@roboserver/protocol';
import { DEFAULT_TRACK, Permission, Resource } from '@roboserver/security';
import type { Session } from './session.js';

export type MediaKind = 'audio' | 'video';

/** Something the controller tried, or the robot was about to do, that the session doesn't allow. */
export interface AccessDenied {
  permission: string;
  resource: string;
}

export class SessionGuard {
  constructor(private readonly session: Session) {}

  /** True when this side enforces: the robot, in a session with a session token. */
  get enforcing(): boolean {
    return this.session.localRole === 'robot' && this.session.secured;
  }

  /** May the controller send messages on this topic (`data.write`)? */
  incomingMessage(topic: string): AccessDenied | null {
    return this.check(Permission.DataWrite, Resource.data(this.session.robotId, topic));
  }

  /** May the controller call this method (`data.write` on topic `rpc/<method>`)? */
  incomingRequest(method: string): AccessDenied | null {
    return this.check(Permission.DataWrite, Resource.data(this.session.robotId, requestTopic(method)));
  }

  /** May the robot send the controller messages on this topic (`data.read`)? */
  outgoingMessage(topic: string): AccessDenied | null {
    return this.check(Permission.DataRead, Resource.data(this.session.robotId, topic));
  }

  /** May the robot send this media to the controller (`video.receive` / `audio.receive`)? */
  outgoingMedia(kind: MediaKind, track: string = DEFAULT_TRACK): AccessDenied | null {
    const resource = kind === 'video' ? Resource.video(this.session.robotId, track) : Resource.audio(this.session.robotId, track);
    return this.check(kind === 'video' ? Permission.VideoReceive : Permission.AudioReceive, resource);
  }

  /** May the controller send this media to the robot (`video.send` / `audio.send`)? */
  incomingMedia(kind: MediaKind, track: string = DEFAULT_TRACK): AccessDenied | null {
    const resource = kind === 'video' ? Resource.video(this.session.robotId, track) : Resource.audio(this.session.robotId, track);
    return this.check(kind === 'video' ? Permission.VideoSend : Permission.AudioSend, resource);
  }

  private check(permission: string, resource: string): AccessDenied | null {
    if (!this.enforcing || this.session.allows(permission, resource)) return null;
    return { permission, resource };
  }
}
