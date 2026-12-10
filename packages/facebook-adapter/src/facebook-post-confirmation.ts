export interface FacebookPostConfirmation {
  status: 'PUBLISHED' | 'PENDING_APPROVAL' | 'REJECTED';
  postUrl?: string;
  additionalPostUrls?: Record<string, string>;
  reason?: string;
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const normalized = (value: string) => value.replace(/\s+/g, ' ').trim();

function groupSegmentFromUrl(rawUrl: string): string | undefined {
  try {
    const match = /^\/groups\/([a-zA-Z0-9._-]+)\//.exec(new URL(rawUrl).pathname);
    return match?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

export function readCrossPostUrls(body: string, additionalGroupUrls: string[]): Record<string, string> {
  if (!additionalGroupUrls.length) return {};
  const targetBySegment = new Map<string, string>();
  for (const url of additionalGroupUrls) {
    const segment = groupSegmentFromUrl(url);
    if (segment && !targetBySegment.has(segment)) targetBySegment.set(segment, url);
  }
  if (!targetBySegment.size) return {};

  const result: Record<string, string> = {};
  for (const line of body.trim().replace(/^for\s*\(;;\);\s*/, '').split('\n')) {
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { continue; }
    const stack: unknown[] = [parsed];
    const seen = new Set<object>();
    let visited = 0;
    while (stack.length > 0 && visited < 2_000) {
      const current = stack.pop();
      visited += 1;
      if (typeof current === 'string') {
        if (!current.includes('/groups/')) continue;
        try {
          const link = new URL(current);
          if (link.protocol !== 'https:' || !['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(link.hostname)
            || link.username || link.password || (link.port && link.port !== '443')) continue;
          const match = /^\/groups\/([a-zA-Z0-9._-]+)\/(posts|permalink)\/[0-9]+\/?$/.exec(link.pathname);
          if (!match) continue;
          const canonicalTarget = targetBySegment.get(match[1]!.toLowerCase());
          if (!canonicalTarget || result[canonicalTarget]) continue;
          link.search = '';
          link.hash = '';
          result[canonicalTarget] = link.href;
        } catch { /* Ignore non-URL strings. */ }
        continue;
      }
      if (!current || typeof current !== 'object' || seen.has(current)) continue;
      seen.add(current);
      if (Array.isArray(current)) {
        for (const item of current) stack.push(item);
      } else {
        for (const value of Object.values(current as Record<string, unknown>)) stack.push(value);
      }
    }
  }
  return result;
}

const CROSS_POST_MUTATION_NAME = /^(?:ComposerStoryCreateMutation|.*CrossPost.*StoryCreate.*|.*Group.*CrossPost.*)$/i;

export function isTaskPostRequest(body: string, groupUrl: string, text: string, actorId: string, imageCount = 0, crossPost = false): boolean {
  try {
    const params = new URLSearchParams(body);
    const friendlyName = params.get('fb_api_req_friendly_name') ?? '';
    if (crossPost ? !CROSS_POST_MUTATION_NAME.test(friendlyName) : friendlyName !== 'ComposerStoryCreateMutation') return false;
    const input = record(record(JSON.parse(params.get('variables') ?? '')).input);
    const message = record(input.message).text;
    const attachments = Array.isArray(input.attachments) ? input.attachments : [];
    const photosMatch = attachments.length === imageCount && attachments.every(item => typeof record(record(item).photo).id === 'string');
    const groupId = new URL(groupUrl).pathname.split('/')[2];
    const audience = record(input.audience);
    const additionalGroupIds = [
      ...(Array.isArray(input.additional_group_ids) ? input.additional_group_ids : []),
      ...(Array.isArray(audience.additional_group_ids) ? audience.additional_group_ids : []),
      ...(Array.isArray(audience.group_ids) ? audience.group_ids : []),
    ].map(id => String(id));
    const audienceMatches = audience.to_id === groupId
      || (crossPost && typeof groupId === 'string' && additionalGroupIds.includes(groupId));
    return !!actorId && audienceMatches
      && input.actor_id === actorId && photosMatch
      && (typeof message === 'string' ? normalized(message) === normalized(text) : !text.trim() && imageCount > 0);
  } catch { return false; }
}

// Inspect only the response to the UI's own, task-scoped creation request. This
// never sends API requests and an HTTP 200 alone is not publication evidence.
export function readPostConfirmation(body: string, groupUrl: string, text: string, additionalGroupUrls: string[] = []): FacebookPostConfirmation | undefined {
  let primaryConfirmation: FacebookPostConfirmation | undefined;
  for (const line of body.trim().replace(/^for\s*\(;;\);\s*/, '').split('\n')) {
    let envelope: Record<string, unknown>;
    try { envelope = record(JSON.parse(line)); } catch { continue; }
    if (Array.isArray(envelope.errors) && envelope.errors.length) return { status: 'REJECTED', reason: 'Facebook báo lỗi khi tạo bài; cần kiểm tra trước khi thử lại.' };
    const created = record(record(envelope.data).story_create);
    const story = record(created.story);
    const target = record(story.to);
    let postUrl: string | undefined;
    try {
      const link = new URL(String(story.url));
      const expected = new URL(groupUrl);
      if (link.protocol === 'https:' && ['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(link.hostname)
        && !link.username && !link.password && (!link.port || link.port === '443')
        && link.pathname.startsWith(expected.pathname)
        && /^(posts|permalink)\/[0-9]+\/?$/.test(link.pathname.slice(expected.pathname.length))) {
        link.search = ''; link.hash = ''; postUrl = link.href;
      }
    } catch { /* Unknown response shape is not success. */ }
    if (target.id !== new URL(groupUrl).pathname.split('/')[2]) continue;
    if (story.is_marked_as_spam_by_admin_assistant === true) return { status: 'REJECTED', postUrl, reason: 'Facebook giữ bài trong mục spam của nhóm. Không gửi lại; hãy kiểm tra công cụ quản trị.' };
    if (Object.keys(record(story.if_viewer_can_learn_more_about_pending_post)).length) {
      primaryConfirmation = { status: 'PENDING_APPROVAL', postUrl };
      break;
    }
    const pendingCard = record(target.if_viewer_can_see_pending_content_card);
    const pendingInfo = record(record(record(record(pendingCard.group_pending_action_card_renderer).group).if_viewer_can_see_pending_content_card).pending_post_info);
    // Public groups can accept membership but still hold a new participant's
    // posts. The creation response may include a feed edge visible only to
    // that author; it is not public publication while participation is pending.
    if (Object.keys(record(pendingCard.if_viewer_cannot_add_pending_participation_content_in_forum)).length
      && typeof pendingInfo.pending_content_section_title === 'string'
      && /Pending admin approval|Chờ.*(?:quản trị|phê duyệt)/i.test(pendingInfo.pending_content_section_title)) {
      primaryConfirmation = { status: 'PENDING_APPROVAL', postUrl };
      break;
    }
    if (typeof story.scheduled_publish_time === 'number' && story.scheduled_publish_time > 0) return { status: 'REJECTED', postUrl, reason: 'Facebook đang lên lịch bài thay vì đăng ngay. Kiểm tra bài đã lên lịch, không gửi lại.' };
    const node = record(record(created.group_feed_story_edge).node);
    const message = record(record(record(record(node.comet_sections).content).story).message);
    if (!postUrl || typeof node.post_id !== 'string' || !/^[0-9]+$/.test(node.post_id)
      || new URL(postUrl).pathname.split('/').filter(Boolean).at(-1) !== node.post_id
      || (typeof message.text === 'string' ? normalized(message.text) !== normalized(text) : !!text.trim())) continue;
    primaryConfirmation = { status: 'PUBLISHED', postUrl };
    break;
  }
  if (!primaryConfirmation) return undefined;
  if (additionalGroupUrls.length > 0) {
    const additionalPostUrls = readCrossPostUrls(body, additionalGroupUrls);
    if (Object.keys(additionalPostUrls).length > 0) {
      return { ...primaryConfirmation, additionalPostUrls };
    }
  }
  return primaryConfirmation;
}
