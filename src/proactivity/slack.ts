// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  createFailFastSlackClient,
  postSlackMessage,
  extractMessageContent,
  buildThreadUrl,
  restoreMentions,
  assertSlackMarkdownLength,
} from '../connectors/slack/client.js';
import type { WebClient } from '@slack/web-api';
import { isArchieIdentity, type SlackRuntime } from '../connectors/slack/runtime.js';
import { exploreBody } from '../connectors/slack/message-body.js';
import { getActiveTaskIds, getTask } from '../tasks/task.js';
import type { Delivery, SourceMessage } from './types.js';

export interface SourceAccess {
  shared: boolean;
  recipientCanRead: boolean;
}
export interface SlackPage {
  messages: SourceMessage[];
  cursor?: string;
}

export interface ObservationSlack {
  inspect(channel: string, recipient?: string): Promise<SourceAccess | null>;
  channels(): Promise<string[]>;
  page(
    channel: string,
    oldest: string,
    latest: string,
    cursor?: string,
    thread?: string,
  ): Promise<SlackPage>;
  dm(user: string): Promise<string>;
  recipient(channel: string): Promise<string | null>;
  verifyDm(channel: string, user: string): Promise<boolean>;
  send(delivery: Delivery): Promise<string | undefined>;
  find(delivery: Delivery): Promise<string | undefined>;
  active(channel: string, thread: string): boolean;
  link(channel: string, thread: string): string;
}

type Payload = Record<string, unknown>;

export async function normalizeSlackSource(
  slack: SlackRuntime,
  raw: Payload,
  channel: string,
  context = false,
): Promise<SourceMessage | null> {
  const edited = raw.edited as { ts?: string } | undefined;
  const ts = typeof raw.ts === 'string' ? raw.ts : '';
  if (!ts || (typeof raw.user !== 'string' && typeof raw.bot_id !== 'string')) return null;
  // The common renderer receives no attachment bodies, downloads or external-link expansion.
  const content = await extractMessageContent(slack, { ...raw, files: [], attachments: [] });
  return {
    channel,
    thread: typeof raw.thread_ts === 'string' ? raw.thread_ts : ts,
    ts,
    version: edited?.ts ?? ts,
    author: String(raw.user ?? raw.bot_id),
    text: exploreBody({ ownText: content.text }, slack.identity.teamId),
    own:
      raw.user === slack.identity.botUserId ||
      (raw.bot_id !== undefined && raw.bot_id === slack.identity.botId) ||
      isArchieIdentity({
        user: typeof raw.user === 'string' ? raw.user : undefined,
        botId: typeof raw.bot_id === 'string' ? raw.bot_id : undefined,
      }),
    context,
    bot:
      typeof raw.bot_id === 'string' ||
      typeof raw.app_id === 'string' ||
      !!raw.bot_profile ||
      raw.subtype === 'bot_message' ||
      raw.user === 'USLACKBOT',
  };
}

export interface ProposalSlack extends ObservationSlack {
  updateProposal(delivery: Delivery, status: string, taskUrl?: string): Promise<void>;
}

export class PublicSlack implements ProposalSlack {
  private readonly client: WebClient;
  constructor(private readonly slack: SlackRuntime) {
    this.client = createFailFastSlackClient(slack, 15_000);
  }

  async inspect(channel: string, recipient?: string): Promise<SourceAccess | null> {
    if (!/^C[A-Z0-9]+$/.test(channel) || !this.slack.identity.teamId) return null;
    const result = await this.client.conversations.info({ channel });
    const c = result.channel;
    if (
      !c ||
      c.is_private !== false ||
      c.is_im !== false ||
      c.is_mpim !== false ||
      c.is_member !== true ||
      c.is_archived !== false ||
      typeof c.is_shared !== 'boolean' ||
      typeof c.is_ext_shared !== 'boolean' ||
      typeof c.is_pending_ext_shared !== 'boolean'
    )
      return null;
    let cursor: string | undefined;
    let recipientCanRead = false;
    if (recipient && !(await this.human(recipient)))
      return {
        shared: c.is_shared || c.is_ext_shared || c.is_pending_ext_shared,
        recipientCanRead: false,
      };
    while (recipient) {
      const page = await this.client.conversations.members({ channel, cursor, limit: 200 });
      recipientCanRead ||= page.members?.includes(recipient) === true;
      cursor = page.response_metadata?.next_cursor || undefined;
      if (!cursor || recipientCanRead) break;
    }
    return { shared: c.is_shared || c.is_ext_shared || c.is_pending_ext_shared, recipientCanRead };
  }

  async channels(): Promise<string[]> {
    const channels: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.users.conversations({
        types: 'public_channel',
        exclude_archived: true,
        limit: 200,
        cursor,
      });
      for (const c of page.channels ?? []) if (c.id) channels.push(c.id);
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return channels;
  }

  async page(
    channel: string,
    oldest: string,
    latest: string,
    cursor?: string,
    thread?: string,
  ): Promise<SlackPage> {
    const args = { channel, oldest, latest, cursor, inclusive: true, limit: 200 };
    const page = thread
      ? await this.client.conversations.replies({ ...args, ts: thread })
      : await this.client.conversations.history(args);
    const messages: SourceMessage[] = [];
    for (const raw of page.messages ?? []) {
      const message = await normalizeSlackSource(this.slack, raw as Payload, channel);
      if (message) messages.push(message);
    }
    return { messages, cursor: page.response_metadata?.next_cursor || undefined };
  }

  private async human(id: string): Promise<boolean> {
    const result = await this.client.users.info({ user: id });
    const user = result.user;
    if (
      !user ||
      user.team_id !== this.slack.identity.teamId ||
      user.is_restricted !== false ||
      user.is_ultra_restricted !== false ||
      user.is_bot !== false ||
      user.is_app_user === true ||
      user.deleted !== false
    )
      return false;
    return true;
  }

  async dm(user: string): Promise<string> {
    if (!(await this.human(user))) throw new Error('Unverified initiative recipient');
    const result = await this.client.conversations.open({ users: user });
    if (!result.channel?.id || !(await this.verifyDm(result.channel.id, user)))
      throw new Error('Recipient DM unavailable');
    return result.channel.id;
  }

  async recipient(channel: string): Promise<string | null> {
    if (!/^D[A-Z0-9]+$/.test(channel)) return null;
    const result = await this.client.conversations.info({ channel });
    const conversation = result.channel as { is_im?: boolean; user?: string } | undefined;
    return conversation?.is_im === true &&
      conversation.user &&
      (await this.human(conversation.user))
      ? conversation.user
      : null;
  }

  async verifyDm(channel: string, user: string): Promise<boolean> {
    return (await this.recipient(channel)) === user;
  }

  send(delivery: Delivery): Promise<string | undefined> {
    if (this.slack.dryRun) return Promise.resolve(undefined);
    return postSlackMessage(this.slack, {
      channel: delivery.channel,
      threadTs: delivery.thread ?? undefined,
      text: delivery.text.replace(/<!(?:channel|here|everyone)>/g, '[group mention]'),
      correlationId: delivery.id,
      actions: deliveryActions(delivery),
    });
  }

  async updateProposal(delivery: Delivery, status: string, taskUrl?: string): Promise<void> {
    if (this.slack.dryRun) return;
    if (!delivery.ts) throw new Error('Proposal card has no Slack timestamp');
    const text = restoreMentions(
      `${delivery.text}\n\n${status}${taskUrl ? `\n[Open task](${taskUrl})` : ''}`,
    );
    assertSlackMarkdownLength(text);
    await this.client.chat.update({
      channel: delivery.channel,
      ts: delivery.ts,
      text,
      blocks: [{ type: 'markdown', text }],
    });
  }

  async find(delivery: Delivery): Promise<string | undefined> {
    // DM reconciliation examines only our outbound correlation IDs; no DM content is ingested.
    if (
      delivery.channel.startsWith('D')
        ? !delivery.recipient || !(await this.verifyDm(delivery.channel, delivery.recipient))
        : !(await this.inspect(delivery.channel))
    )
      return undefined;
    let cursor: string | undefined;
    for (let pageNo = 0; pageNo < 10; pageNo++) {
      const args = {
        channel: delivery.channel,
        cursor,
        oldest: String(delivery.created / 1000 - 60),
        include_all_metadata: true,
        limit: 200,
      };
      const page = delivery.thread
        ? await this.client.conversations.replies({ ...args, ts: delivery.thread })
        : await this.client.conversations.history(args);
      const found = page.messages?.find(
        (m) =>
          m.metadata?.event_type === 'archie_initiative' &&
          (m.metadata.event_payload as Record<string, unknown> | undefined)?.delivery ===
            delivery.id &&
          (m.user === this.slack.identity.botUserId || m.bot_id === this.slack.identity.botId),
      );
      if (found?.ts) return found.ts;
      cursor = page.response_metadata?.next_cursor || undefined;
      if (!cursor) break;
    }
    return undefined;
  }

  active(channel: string, thread: string): boolean {
    return getActiveTaskIds().some((id) => {
      const task = getTask(id);
      return (
        task?.agent?.session.active === true &&
        Object.values(task.metadata.channels).some(
          (c) => c.type === 'slack' && c.channel_id === channel && c.thread_id === thread,
        )
      );
    });
  }

  link(channel: string, thread: string): string {
    return (
      buildThreadUrl(this.slack, channel, thread) ??
      `https://app.slack.com/archives/${channel}/p${thread.replace('.', '')}`
    );
  }
}

function deliveryActions(delivery: Delivery) {
  const recipient = delivery.recipient;
  if (!delivery.channel.startsWith('D') || !recipient) return;

  if (delivery.proposal) {
    return [
      {
        type: 'button',
        text: { type: 'plain_text', text: 'Start task' },
        action_id: 'initiative_start_task',
        value: `${delivery.id}:start:${delivery.proposal.version}`,
        visible_to_user_ids: [recipient],
      },
    ];
  }

  if (delivery.matters.length !== 1) return;
  return ['handled', 'later', 'not useful', 'stop following'].map((action) => ({
    type: 'button',
    text: { type: 'plain_text', text: action },
    action_id: `initiative_${action.replaceAll(' ', '_')}`,
    value: `${delivery.id}:${action}`,
    visible_to_user_ids: [recipient],
  }));
}
