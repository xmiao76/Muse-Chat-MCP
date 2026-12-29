// Video generation continues asynchronously after the first chat reply.
// Keep this opt-in outside muse_chat (the OpenAI shim also has decision-only calls).
export function isVideoRequest(prompt = '') {
  const s = prompt.trim()
  // "Generate a link for the video" must never authorize a new render.
  if (/^(?:please\s+)?(?:generate|create|make)\s+(?:(?:a|the|fresh|direct|48[- ]hour|mp4|download|video|public)\s+)*(?:link|url)\b/i.test(s)) return false
  if (/\b(?:script|plan|prompt|caption|summary|thumbnail|storyboard|tutorial|code|description|subtitles?)\b[^.!?\n]{0,30}\b(?:for|of|from)\b/i.test(s)) return false
  return /^(?:please\s+)?(?:generate|create|make|render|produce)\b[^!?\n]{0,90}?\b(?:video|mp4|clip|animation)\b(?!\s+(?:script|player|plan|prompt|caption|summary|thumbnail|storyboard|tutorial|code|description|subtitles?)\b)/i.test(s)
    || /^(?:please\s+)?animate\s+(?:this|the|my|these|an?)\b/i.test(s)
    || /^(?:请|帮我|请帮我)?(?:生成|制作|创建|做)[^。？\n]{0,45}(?:视频|短片|动画|MP4)/i.test(s)
}

// The file will be public to anyone with its URL. Require an explicit request
// for a link, even when the caller explicitly enabled video polling.
export function forbidsVideoLink(prompt) {
  return /\b(?:private|privately|local only|do not share|never share|don['’]t share)\b|\b(?:no|never|without|do not|don['’]t)\b[^.!?,;]{0,40}\b(?:links?|urls?|upload|public|publish|sharing)\b|不(?:要|用|可).{0,12}(?:链接|上传|分享|公开)|私密/i.test(prompt.replace(/\s+/g, ' '))
}

export function requestsVideoLink(prompt) {
  const s = prompt.replace(/\s+/g, ' ')
  if (forbidsVideoLink(s)) return false
  if (/\b(?:link|url)\s+(?:to|for)\s+(?:the |my |an? )?(?:source|reference|attachment|image|website|tutorial|documentation)\b/i.test(s)) return false
  return isVideoLinkRetry(s)
    || /\b(?:return|provide|give|deliver|include|send|share|post|supply|output|need|want)\b[^.!?;]{0,96}\b(?:link|url)\b|(?:返回|提供|给我|附上|发我|输出).{0,24}(?:链接|地址|URL)/i.test(s)
}

// Only the fixed recovery request is sent automatically. Recognize a narrow set
// of equivalent standalone requests from callers without matching extra tasks.
export const VIDEO_LINK_RETRY = 'Please provide a fresh 48-hour download link for the existing original MP4 in this thread. Use only that generated video. Do not generate a new clip or edit the original.'
export function isVideoLinkRetry(prompt = '') {
  const s = prompt.trim().replace(/\s+/g, ' ')
  if (s === VIDEO_LINK_RETRY) return true
  if (/^请?(?:返回|提供|给我|发我)(?:本次|刚刚?|已经?)生成的(?:视频|短片|MP4)的?(?:直接)?下载(?:链接|地址|URL)[。！!]?$/i.test(s)) return true
  const request = /^(?:please )?(?:provide|send|give|return|share|create|generate|make)(?: me)? (?:a |the )?(?:fresh )?(?:direct )?(?:48[- ]hour )?(?:mp4 )?(?:download )?(?:link|url) (?:for|to) (?:the |this )?(.+?)(?: in this (?:chat|thread))?[.!]?$/i.exec(s)
  return !!request && /^(?:(?:existing|original|previous|last|just[- ]generated|generated|most recent)(?: original)? (?:video|mp4|clip)|(?:video|mp4|clip) (?:that )?you (?:just )?(?:generated|made|created|rendered))$/i.test(request[1])
}

// Runs inside the page. Read the prompt and inspect the real Muse card again
// in the same synchronous step as the click to avoid acting on a changed tab.
export function inspectVideo({ selectors, prompt, previousUsers, thread, continued, allowLink, expanded, priorPrompt, expectedFile,
  linkRetry = false, allowGeneration = false, generationApproved = false, approvalSeen = false, readOnly = false }) {
  const clean = s => (s || '').replace(/\s+/g, ' ').trim()
  const visible = e => e.getClientRects().length > 0 && e.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  const blocked = { videoStatus: 'needs_approval', needsApproval: true, approvalReason: 'unrecognized_card' }
  const pending = { videoStatus: 'pending' }
  const changed = { videoStatus: 'thread_changed', error: 'Muse chat changed. Check the original thread before continuing.' }
  if (location.origin !== 'https://muse.ai' || !/^(?:\/|\/thread\/[\w-]+\/?)$/.test(location.pathname)
      || (thread && location.pathname !== thread)) return changed
  const messages = [...document.querySelectorAll(selectors.message)]
  const users = messages.filter(m => m.matches(selectors.user))
  if (users.length <= previousUsers) return pending
  const user = users.at(-1)
  const matchesPrompt = (el, text) => {
    const sent = clean(el.innerText).replace(/^(?:You:|User message:)\s*/i, '')
    const paragraphs = [...el.querySelectorAll('p')].filter(visible).map(e => e.innerText).join(' ')
    return !!clean(text) && (sent === clean(text) || clean(paragraphs) === clean(text))
  }
  if (users.length !== previousUsers + 1 || !matchesPrompt(user, prompt)) return changed
  if (linkRetry && (!priorPrompt || users.length < 2 || !matchesPrompt(users.at(-2), priorPrompt))) {
    return { ...blocked, approvalReason: 'unverified_previous_request' }
  }
  const replies = messages.slice(messages.indexOf(user) + 1).filter(m => m.matches(selectors.assistant))
  // A link-only request can receive an approval before any assistant text.
  // Limit its scope to the immediately preceding turn's rendered media.
  const prior = linkRetry && users.length >= 2
    ? messages.slice(messages.indexOf(users.at(-2)) + 1, messages.indexOf(user)).filter(m => m.matches(selectors.assistant))
    : []
  const clipSelector = '[aria-label^="Open animated video "]'
  const clipNodes = (linkRetry ? prior : replies).flatMap(m => [...m.querySelectorAll(clipSelector)])
  const clips = new Set(clipNodes.map(el => clean(el.getAttribute('aria-label')).slice('Open animated video '.length)))
  const generated = /^media-generation-[\w-]+-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.mp4$/i
  const file = clips.size === 1 ? [...clips][0] : null
  if (expectedFile && file !== expectedFile) return { ...blocked, approvalReason: 'clip_mismatch' }
  const responses = [...prior, ...replies].map(m => clean(m.innerText)).join('\n')
  const refused = /\b(?:cancelled|canceled|denied|declined|refused|rejected|private|do not share|not authorized|not approved|not allowed)\b|拒绝|取消|私密/i.test(responses)
  if (linkRetry && (refused || !file || !generated.test(file) || !clipNodes.some(visible) || !thread?.startsWith('/thread/')
      || replies.some(m => m.querySelector(clipSelector)))) {
    return { ...blocked, approvalReason: refused ? 'sharing_declined' : 'missing_or_ambiguous_clip' }
  }
  const urls = new Set()
  for (const message of replies) {
    for (const el of message.querySelectorAll('a[href], video[src], video source[src]')) {
      const url = new URL(el.href || el.src, location.href)
      if (el.matches('a')) {
        if (url.origin === 'https://muse.ai' && /^\/files\/.+\.mp4$/i.test(url.pathname)
            && ((!linkRetry && !clips.size) || (clips.size === 1 && clips.has(url.pathname.split('/').at(-1))))) urls.add(url.href)
      } else if (!allowLink && ['blob:', 'https:'].includes(url.protocol)) {
        urls.add(url.href)
      }
    }
  }
  if (urls.size) return { videoStatus: 'ready', videoUrls: [...urls] }
  const notice = [...document.querySelectorAll(selectors.errorNotice)].find(e => visible(e)
    && (!e.closest(selectors.message) || replies.includes(e.closest(selectors.message))))
  if (notice) return { videoStatus: 'failed', error: clean(notice.innerText) || 'Muse reported an error.' }
  const last = clean(replies.at(-1)?.innerText)
  if (/^(?:sorry\b|i (?:can['’]?t|couldn['’]?t|cannot|was unable)|(?:the )?(?:video )?(?:render|generation) failed|视频生成失败|无法生成)/i.test(last)) {
    return { videoStatus: 'failed', error: 'Muse did not generate the video. See the reply.' }
  }

  if ([...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].some(visible)) {
    return { ...blocked, approvalReason: 'other_dialog' }
  }
  const panels = [...document.querySelectorAll(selectors.approvalStack)].filter(e =>
    visible(e) && e.querySelector('button, [data-testid="hatch-inline-approval-card"]'))
  if (!panels.length) {
    if ([...document.querySelectorAll(selectors.stopButton)].some(visible)
        || document.querySelector(selectors.composerRoot)?.getAttribute('aria-busy') === 'true') return pending
    const eligible = allowLink && !linkRetry && previousUsers === 0 && !!thread?.startsWith('/thread/')
      && thread !== '/thread/new' && !!file && generated.test(file) && clipNodes.some(visible) && !refused
      && !replies.some(m => m.querySelector('a[href]') || /https?:\/\//i.test(m.innerText))
    if (/upload (?:attempt )?(?:was )?interrupted/i.test(last)) {
      return { videoStatus: 'upload_interrupted', canRetryLink: eligible && /no download link/i.test(last),
        retryFile: file, responses,
        error: 'Muse interrupted link creation. Check the existing video before generating another.' }
    }
    // Muse sometimes finishes with just the playable clip and no upload task.
    // Keep polling first so a delayed card or the link itself can arrive.
    if (eligible && !continued && !expanded && !approvalSeen && replies.at(-1)?.querySelector(clipSelector)
        && !/\b(?:uploading|publishing|creating (?:a |the )?link|awaiting approval)\b/i.test(last)) {
      return { ...pending, canRetryLink: true, retryFile: file, responses }
    }
    return pending
  }
  if (readOnly || panels.length !== 1 || !thread || thread === '/thread/new') return blocked
  const cards = panels[0].querySelectorAll('[data-testid="hatch-inline-approval-card"]')
  const card = cards[0]
  if (cards.length !== 1 || !visible(card) || card.closest('[data-message-item]')
      || card.querySelector('input, select, [role="checkbox"], [role="switch"]')
      || !card.matches('[data-hatch-single-approval="true"][data-hatch-approval-surface="chat"]')) return blocked
  const buttons = [...panels[0].querySelectorAll('button')].filter(visible)
  const approve = card.querySelector('button[data-hatch-approval-primary-action="true"]')
  if (buttons.length !== 2 || !buttons.includes(approve) || clean(approve.innerText) !== 'Allow'
      || !buttons.every(b => card.contains(b)) || !buttons.some(b => clean(b.innerText) === 'Deny')) return blocked
  const disabled = approve.closest('[disabled],[aria-disabled="true"],[inert],a[href]')
  const label = clean(card.innerText)
  // Only a plain, single-use generation confirmation. No extra terms, purchase,
  // account permissions, additional buttons or persistent settings.
  if (/^Allow Muse to generate (?:this|a) video\?\s*Allow\s*Deny$/.test(label)) {
    if (!allowGeneration || linkRetry || clips.size || continued || !thread.startsWith('/thread/')
        || card.querySelector('a, [role="button"]')) return blocked
    if (generationApproved) return { videoStatus: 'confirming' }
    if (disabled) return pending
    approve.click()
    return { videoStatus: 'confirming', clicked: true, stage: 'generation' }
  }
  if (!allowLink || refused || !label.startsWith('Allow Muse to upload this file and create a public link?')) return blocked
  if ((linkRetry || previousUsers > 0) && clips.size !== 1) return { ...blocked, approvalReason: 'missing_or_ambiguous_clip' }
  if (continued) return { videoStatus: 'confirming' }
  const preview = card.querySelector('[data-testid="hatch-approval-request-preview"]')
  if (!preview || !visible(preview)) {
    const details = [...card.querySelectorAll('[role="button"]')].find(b =>
      visible(b) && clean(b.innerText).endsWith('Show details') && !b.closest('a,button'))
    if (expanded) return { ...blocked, approvalReason: 'preview_loading' }
    if (!details) return { ...blocked, approvalReason: 'missing_preview' }
    details.click()
    return { ...pending, expanded: true }
  }
  const fields = [...preview.querySelectorAll('dt')].map(dt => {
    const value = dt.nextElementSibling
    return [clean(dt.innerText), value?.matches('dd') && visible(dt) && visible(value) ? clean(value.innerText) : '']
  })
  const { File, Size, Visibility, Expires } = Object.fromEntries(fields)
  if (fields.length !== 4 || preview.querySelectorAll('dd').length !== 4
      || !generated.test(File)
      || !/^[1-9]\d* B$/.test(Size) || Visibility !== 'Anyone with the link can access this file'
      || Expires !== 'In 48 hr') return { ...blocked, approvalReason: 'unexpected_upload_details' }
  if (clips.size && (clips.size !== 1 || !clips.has(File))) return { ...blocked, approvalReason: 'clip_mismatch' }
  if (!linkRetry && !replies.length) return { ...blocked, approvalReason: 'awaiting_video_reply' }
  if (disabled) return { ...pending, waitingForApproval: true }
  approve.click()
  return { videoStatus: 'confirming', clicked: true, stage: 'link' }
}
