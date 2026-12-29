import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildServer } from '../muse-server.mjs'
import { driver, SELECTORS } from '../muse-driver.mjs'
import { isVideoRequest, isVideoLinkRetry, requestsVideoLink, inspectVideo, VIDEO_LINK_RETRY } from '../muse-video.mjs'

const prompt = 'Generate one new 4-second MP4 animation using the attached frame. Return the download link.'
const origin = 'https://muse.ai'
const file = 'media-generation-boat-0-12345678-abcd-1234-9876-abcdef012345.mp4'
const bubble = '<div role="button" aria-label="Open animated video ' + file + '">Video duration: 0:05</div>'
const interrupted = "Missing part: no download link — the upload attempt was interrupted and its outcome is unknown, so I didn't retry it."
const followUp = 'Please provide the direct download link for the video you just generated in this thread.'
const approval = `<div data-hatch-composer-approval-stack>
  <div data-testid="hatch-inline-approval-card" data-hatch-single-approval="true" data-hatch-approval-surface="chat">
    <span>Allow Muse to upload this file and create a public link?</span>
    <div role="button">Show details</div>
    <dl data-testid="hatch-approval-request-preview">
      <dt>File</dt><dd>${file}</dd>
      <dt>Size</dt><dd>123450 B</dd>
      <dt>Visibility</dt><dd>Anyone with the link can access this file</dd>
      <dt>Expires</dt><dd>In 48 hr</dd>
    </dl>
    <button data-hatch-approval-primary-action="true">Allow</button><button>Deny</button>
  </div>
</div>`
let browser, page
before(async () => {
  browser = await chromium.launch({ channel: process.env.MUSE_CHANNEL || 'chrome', headless: true })
  const context = await browser.newContext({ serviceWorkers: 'block' })
  // Isolated test browser. All HTTP requests are fulfilled locally.
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
    '<div data-hatch-composer-root><textarea></textarea></div><main></main>' }))
  page = await context.newPage()
  driver.ctx = context
  driver.page = page
})
after(async () => { await browser?.close() })
beforeEach(async () => {
  driver._continuedVideos.clear()
  await page.goto(origin + '/thread/test')
  await page.evaluate(() => {
    window.clicks = window.sends = 0
    window.addReply = html => {
      const el = document.createElement('div')
      el.dataset.messageItem = ''
      el.dataset.messageRole = 'assistant'
      el.innerHTML = html
      document.querySelector('main').append(el)
    }
    document.addEventListener('click', e => { if (e.target.closest('button')) window.clicks++ })
    document.querySelector('textarea').onkeydown = e => {
      if (e.key !== 'Enter') return
      e.preventDefault()
      window.sends++
      const user = document.createElement('div')
      user.dataset.messageItem = ''
      user.dataset.messageRole = 'user'
      user.innerText = 'You: ' + e.target.value
      document.querySelector('main').append(user)
      e.target.value = ''
      window.addReply('Generating your 4-second clip. I will deliver the original when ready.')
    }
  })
})
const watch = (args = {}) => page.evaluate(inspectVideo, {
  selectors: SELECTORS, thread: '/thread/test', previousUsers: 0, prompt, continued: false, allowLink: true, ...args,
})
const seed = async () => {
  await page.locator('textarea').fill(prompt)
  await page.locator('textarea').press('Enter')
}

async function connectMuse(t) {
  const server = buildServer()
  const client = new Client({ name: 'muse-video-test', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  t.after(async () => { await client.close(); await server.close() })
  await server.connect(b)
  await client.connect(a)
  return async (name, args) => {
    const result = await client.callTool({ name, arguments: args })
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
}

async function stageExistingClip() {
  await seed()
  await page.evaluate(({ bubble, approval, file }) => {
    window.addReply('Here is your original video.')
    window.addReply(bubble)
    document.querySelector('textarea').addEventListener('keydown', e => {
      if (e.key !== 'Enter') return
      document.querySelector('main').lastElementChild.remove()
      document.body.insertAdjacentHTML('beforeend', approval)
      document.querySelector('[data-hatch-approval-primary-action]').onclick = () => {
        window.addReply('<a href="/files/' + file + '">Original MP4</a>')
      }
    })
  }, { bubble, approval, file })
}

test('MCP watches a natural download follow-up with video omitted and no reply before Allow', async t => {
  const call = await connectMuse(t)
  await stageExistingClip()
  const r = await call('muse_chat', { prompt: followUp, chat: page.url(), timeout_sec: 5 })
  assert.equal(r.videoStatus, 'ready')
  assert.equal(r.generationApproved, false)
  assert.equal(r.linkRetry, true)
  assert.equal(r.continued, true)
  assert.deepEqual(r.videoUrls, [origin + '/files/' + file])
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [2, 1])
})

test('MCP video:false leaves the card alone. A separate wait can resume without resending', async t => {
  const call = await connectMuse(t)
  await stageExistingClip()
  const manual = await call('muse_chat', { prompt: followUp, chat: page.url(), video: false, timeout_sec: 5 })
  assert.equal(manual.needsApproval, true)
  assert.equal(manual.approvalReason, 'automatic_approvals_disabled')
  assert.ok(!manual.timedOut)
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [2, 0])
  await page.locator('textarea').evaluate(el => { el.hidden = true })
  const resumed = await call('muse_wait_video', { chat: manual.threadUrl, timeout_sec: 4 })
  assert.equal(resumed.videoStatus, 'ready')
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [2, 1])
})

test('link-only approval rejects changed, ambiguous, private and unrelated clips', async () => {
  await stageExistingClip()
  await page.locator('textarea').fill(followUp)
  await page.locator('textarea').press('Enter')
  const check = { prompt: followUp, previousUsers: 1, priorPrompt: prompt, linkRetry: true }
  assert.equal((await watch({ ...check, expectedFile: file.replace('boat', 'another') })).approvalReason, 'clip_mismatch')
  await page.locator('dd').first().evaluate(el => { el.textContent = el.textContent.replace('boat', 'another') })
  assert.equal((await watch(check)).approvalReason, 'clip_mismatch')
  await page.locator('dd').first().evaluate((el, name) => { el.textContent = name }, file)
  const originalPrompt = page.locator(SELECTORS.user).first()
  for (const text of ['Generate a video. Keep it private.', 'Generate a clip. Do not upload.', 'Describe the attachment.']) {
    await originalPrompt.evaluate((el, value) => { el.innerText = value }, text)
    const r = await driver.waitVideo(page.url(), 250)
    assert.equal(r.approvalReason, 'unverified_previous_request')
  }
  await originalPrompt.evaluate((el, text) => { el.innerText = text }, prompt)
  await page.locator(SELECTORS.user).last().evaluate((el, extra) => {
    el.previousElementSibling.insertAdjacentHTML('beforeend', extra)
  }, bubble.replace('boat', 'another'))
  assert.equal((await watch(check)).approvalReason, 'missing_or_ambiguous_clip')
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [2, 0])
})
test('recognizes clip generation but leaves ordinary requests alone', () => {
  for (const s of [prompt, 'Generate one MP4 video', 'Please make a video.', '生成一个四秒的视频']) {
    assert.equal(isVideoRequest(s), true, s)
  }
  for (const s of ['Generate a caption for this video', 'Make a video script', 'Review this video', 'Hello']) {
    assert.equal(isVideoRequest(s), false, s)
  }
})
test('recognizes explicit follow-ups about the existing clip, never mixed requests', () => {
  for (const s of [followUp, VIDEO_LINK_RETRY, 'Send me a download URL for the existing MP4.',
    'Generate a direct MP4 download link for the video you just generated in this chat.',
    'Create a link to the original video.',
    'Please give me the 48-hour link for the clip you just made.', '请提供刚刚生成的视频的下载链接。']) {
    assert.equal(isVideoLinkRetry(s), true, s)
    assert.equal(isVideoRequest(s), false, s)
    assert.equal(requestsVideoLink(s), true, s)
  }
  for (const s of ['How can I get the download link?', 'Please send a link.',
    'Return the download link for my attachment.', 'Send a link for a different video.',
    'Do not provide the download link for the video you just generated.',
    followUp + ' Also post it to my feed.', followUp + ' Keep it private.',
    'Please provide a permanent link for the last MP4.', 'Please link to the video tutorial.']) {
    assert.equal(isVideoLinkRetry(s), false, s)
  }
})
test('waits past initial reply, confirms once and returns only the new clip', async () => {
  await page.evaluate(approval => {
    window.addReply('<a href="/files/old.mp4">Old clip</a><button>Generate video</button>')
    document.querySelector('textarea').addEventListener('keydown', e => {
      if (e.key !== 'Enter') return
      setTimeout(() => {
        const card = document.createElement('div')
        card.innerHTML = approval
        document.body.append(card)
        card.querySelector('button').onclick = () => setTimeout(() => {
          card.remove()
          window.addReply('<a href="/files/new.mp4?test=1">Download MP4</a>')
        }, 900)
      }, 1600)
    })
  }, approval)
  const r = await driver.chat(prompt, { video: true, timeoutMs: 10000 })
  assert.equal(r.videoStatus, 'ready')
  assert.equal(r.continued, true)
  assert.deepEqual(r.videoUrls, [origin + '/files/new.mp4?test=1'])
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1, 1])
})
test('a timeout resumes without resubmission or a second confirmation', async () => {
  await page.evaluate(approval => document.querySelector('textarea').addEventListener('keydown', e => {
    if (e.key === 'Enter') document.body.insertAdjacentHTML('beforeend', approval)
  }), approval)
  const r = await driver.chat(prompt, { video: true, timeoutMs: 1000 })
  assert.equal(r.timedOut, true)
  assert.equal(r.continued, true)
  await page.evaluate(() => setTimeout(() => window.addReply('<a href="/files/result.mp4">Download</a>'), 400))
  const done = await driver.waitVideo(r.threadUrl, 4000)
  assert.equal(done.videoStatus, 'ready')
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1, 1])
})
test('does not touch unrelated dialogs, credit purchases or sharing', async () => {
  await seed()
  for (const html of [
    'Access your files?<button>Allow once</button>',
    'Share your video?<button>Continue</button>',
    'Buy credits for video generation?<button>Continue</button>',
    'Video generation<button>Continue</button><button>Confirm</button>',
    'Video generation<button>Always allow</button>',
  ]) {
    await page.evaluate(html => {
      document.querySelector('[role=dialog]')?.remove()
      const el = document.createElement('div')
      el.role = 'dialog'
      el.innerHTML = html
      document.body.append(el)
    }, html)
    assert.equal((await watch()).needsApproval, true, html)
  }
  assert.equal(await page.evaluate(() => window.clicks), 0)
})
test('ignores hidden and stale actions, user attachments, and thread switches', async () => {
  await seed()
  await page.evaluate(() => {
    const user = document.querySelector('[data-message-role=user]')
    const p = document.createElement('p')
    p.textContent = user.innerText.replace(/^You:\s*/, '')
    user.replaceChildren(p)
    user.insertAdjacentHTML('beforeend','<a href="/files/in.mp4" download>Ref</a>')
    window.addReply('<a href="/files/frame.png">frame</a><button hidden>Generate video</button>')
  })
  assert.equal((await watch()).videoStatus, 'pending')
  await page.evaluate(() => window.addReply('<button>Generate video</button>'))
  assert.equal((await watch({ previousUsers: 1 })).videoStatus, 'pending')
  assert.equal((await watch({ prompt: 'different' })).videoStatus, 'thread_changed')
  assert.equal((await watch({ thread: '/thread/other' })).videoStatus, 'thread_changed')
  await assert.rejects(driver.waitVideo('https://muse.ai.example.com/thread/test'), /Expected a Muse/)
  assert.equal(await page.evaluate(() => window.clicks), 0)
})
test('a pre-existing approval prevents submission', async () => {
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend',
    '<div data-hatch-composer-approval-stack>Video generation<button>Continue</button></div>'))
  const r = await driver.chat(prompt, { video: true, timeoutMs: 1000 })
  assert.equal(r.videoStatus, 'not_sent')
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [0, 0])
})
test('only an explicit link request can grant a public upload', () => {
  for (const s of ['Return the downloadable video link.', 'Return the video link.', 'Provide its MP4 URL.', '请返回视频下载链接']) {
    assert.equal(requestsVideoLink(s), true)
  }
  for (const s of ['Generate a video.', 'No link please.', 'Please do not send a link.',
    'Keep private. Return a download link.', 'Do not upload. Include a link.', '不要提供下载链接',
    'Generate a video. Include a link to my website.', 'Generate a clip. Return the link for the reference image.']) {
    assert.equal(requestsVideoLink(s), false)
  }
})
test('no other file, duration or approval card is automatically allowed', async () => {
  await seed()
  for (const html of [
    approval.replace(file, 'my-local.mp4'), approval.replace('.mp4', '.png'),
    approval.replace('48 hr', '72 hr'), approval.replace('Anyone with the link', 'Everyone'),
    approval.replace('Allow Muse to upload this file', 'Allow Muse to post this file'),
    approval.replace('data-hatch-single-approval="true"', 'data-hatch-single-approval="false"'),
    approval.replace('>Allow<', '>Always allow<'), approval + approval,
  ]) {
    await page.evaluate(html => {
      document.querySelectorAll('[data-hatch-composer-approval-stack]').forEach(el => el.remove())
      document.body.insertAdjacentHTML('beforeend', html)
    }, html)
    assert.equal((await watch()).needsApproval, true)
  }
  await page.evaluate(() => document.querySelector('[data-hatch-composer-approval-stack]').remove())
  assert.equal((await watch({ allowLink: false })).needsApproval, true)
  assert.equal(await page.evaluate(() => window.clicks), 0)
})
test('inspects a collapsed preview before allowing the link', async () => {
  await seed()
  await page.evaluate(html => {
    document.body.insertAdjacentHTML('beforeend', html)
    const preview = document.querySelector('dl')
    preview.hidden = true
    document.querySelector('[role=button]').onclick = () => { preview.hidden = false }
  }, approval)
  assert.equal((await watch()).expanded, true)
  assert.equal(await page.evaluate(() => window.clicks), 0)
  assert.equal((await watch({ expanded: true })).clicked, true)
  assert.equal(await page.evaluate(() => window.clicks), 1)
})
test('new side chat follows the permanent thread URL after sending', async () => {
  await page.evaluate(html => {
    const btn = document.createElement('button')
    btn.dataset.testid = 'hatch-chat-compose'
    btn.onclick = () => history.pushState({}, '', '/thread/new')
    document.body.append(btn)
    document.querySelector('textarea').addEventListener('keydown', e => {
      if (e.key !== 'Enter') return
      setTimeout(() => {
        history.pushState({}, '', '/thread/actual')
        document.body.insertAdjacentHTML('beforeend', html)
        document.querySelector('[data-hatch-approval-primary-action]').onclick = () => {
          window.addReply('<a href="/files/output.mp4">video</a>')
        }
      }, 400)
    })
  }, approval)
  const r = await driver.chat(prompt, { video: true, timeoutMs: 5000, newThread: true })
  assert.equal(r.threadUrl, origin + '/thread/actual')
  assert.equal(r.videoStatus, 'ready')
  assert.equal(r.continued, true)
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1, 2])
})

const generateCard = approval.replace(/<span>[^]*?<button /, '<span>Allow Muse to generate this video?</span><button ')

test('independent generation and upload confirmations, once each, before any text response', async () => {
  await page.evaluate(({generateCard, approval, bubble, file}) => {
    document.querySelector('textarea').addEventListener('keydown', e => {
      if (e.key !== 'Enter') return
      document.querySelector('[data-message-role=assistant]').remove()
      document.body.insertAdjacentHTML('beforeend', generateCard)
      const stack = document.querySelector('[data-hatch-composer-approval-stack]')
      stack.querySelector('button').onclick = () => {
        setTimeout(() => {
          stack.remove()
          window.addReply(bubble)
          document.body.insertAdjacentHTML('beforeend', approval)
          document.querySelector('[data-hatch-approval-primary-action]').onclick = () => {
            window.addReply('<a href="/files/' + file + '">Download</a>')
          }
        }, 1050)
      }
    })
  }, {generateCard, approval, bubble, file})
  const r = await driver.chat(prompt, { video: true, timeoutMs: 7000 })
  assert.equal(r.videoStatus, 'ready')
  assert.equal(r.generationApproved, true)
  assert.equal(r.continued, true)
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1, 2])
})

test('generation cannot grant extra terms, payment, permissions or persistent access', async () => {
  await seed()
  for (const html of [
    generateCard.replace('video?', 'video for $1?'),
    generateCard.replace('video?', 'video? Buy credits.'),
    generateCard.replace('video?', 'video? Upload other files?'),
    generateCard.replace('<span>', '<input type="checkbox"><span>'),
    generateCard.replace('>Allow<', '>Always allow<'),
    generateCard.replace('generate this video', 'access your camera'),
  ]) {
    await page.evaluate(html => {
      document.querySelector('[data-hatch-composer-approval-stack]')?.remove()
      document.body.insertAdjacentHTML('beforeend', html)
    }, html)
    assert.equal((await watch({allowGeneration:true})).needsApproval, true)
  }
  assert.equal(await page.evaluate(() => window.clicks), 0)
})

test('confirms a matching 48-hour upload on a link-only retry with no assistant reply', async () => {
  await seed()
  await page.evaluate(({bubble, approval, file, retry}) => {
    window.addReply(bubble)
    const q = document.createElement('div')
    q.dataset.messageItem = ''
    q.dataset.messageRole = 'user'
    q.innerText = 'You: ' + retry
    document.querySelector('main').append(q)
    document.querySelector('textarea').hidden = true
    document.body.insertAdjacentHTML('beforeend', approval)
    document.querySelector('[data-hatch-approval-primary-action]').onclick = () => {
      window.addReply('<a href="/files/' + file + '">Ready</a>')
    }
  },{bubble, approval, file, retry: VIDEO_LINK_RETRY})
  const r = await driver.waitVideo(page.url(), 5000)
  assert.equal(r.linkRetry, true)
  assert.equal(r.videoStatus, 'ready')
  assert.deepEqual(r.videoUrls, [origin+'/files/'+file])
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1, 1])
})

test('when the card takes time to hydrate, recheck the details and never click twice', async () => {
  await seed()
  await page.evaluate(html => {
    document.body.insertAdjacentHTML('beforeend',html)
    const dl = document.querySelector('dl')
    dl.hidden = true
    document.querySelector('[role=button]').onclick = () => {
      setTimeout(() => { dl.hidden = false },1150)
    }
    document.querySelector('[data-hatch-approval-primary-action]').onclick = () => window.addReply('<a href="/files/demo.mp4">OK</a>')
  },approval)
  const result = await driver.waitVideo(page.url(), 6000)
  assert.equal(result.videoStatus, 'ready')
  assert.equal(await page.evaluate(() => window.clicks), 1)
})

test('a mismatched generated file or ambiguous clip cannot be shared', async () => {
  await seed()
  await page.evaluate(({bubble,approval})=>{
    window.addReply(bubble.replace('boat-', 'other-'))
    document.body.insertAdjacentHTML('beforeend',approval)
  }, {bubble,approval})
  assert.equal((await watch()).approvalReason, 'clip_mismatch')
  await page.evaluate(html=>window.addReply(html), bubble)
  assert.equal((await watch()).approvalReason, 'clip_mismatch')
  assert.equal(await page.evaluate(() => window.clicks), 0)
})

async function simulateLinkRecovery(completion, call) {
  await page.evaluate(({approval, bubble, file, completion}) => {
    const editor = document.querySelector('textarea')
    window.prompts = []
    editor.addEventListener('keydown',e=>{
      if (e.key!=='Enter') return
      window.prompts.push([...document.querySelectorAll('[data-message-role=user]')].at(-1).innerText)
      if(window.sends === 1) {
        window.addReply(bubble)
        if (completion) window.addReply(completion)
      } else {
        document.querySelector('main').lastElementChild.remove()
        document.body.insertAdjacentHTML('beforeend',approval)
        document.querySelector('[data-hatch-approval-primary-action]').onclick = () => {
          window.addReply('<a href="/files/' + file + '">MP4</a>')
        }
      }
    })
  },{approval,bubble,file,completion})
  const r = call ? await call('muse_chat', { prompt, timeout_sec: 18 })
    : await driver.chat(prompt, { video: true, timeoutMs: 18000 })
  assert.equal(r.videoStatus,'ready')
  assert.equal(r.linkRetry,true)
  assert.deepEqual(await page.evaluate(()=>window.prompts),['You: '+prompt,'You: '+VIDEO_LINK_RETRY])
  assert.equal(await page.evaluate(()=>window.clicks),1)
  const resumed = await driver.waitVideo(page.url(), 2000)
  assert.equal(resumed.videoStatus, 'ready')
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [2, 1])
}

test('interrupted upload sends only one link request and never a second render', async () => {
  await simulateLinkRecovery(interrupted)
})

test('completed video bubble with no link recovers in the original call', async t => {
  const call = await connectMuse(t)
  await simulateLinkRecovery(null, call)
})

test('a late direct link cancels link recovery and never sends a follow-up', async () => {
  await seed()
  await page.evaluate(({ bubble, file }) => {
    window.addReply(bubble)
    setTimeout(() => window.addReply('<a href="/files/' + file + '">Download MP4</a>'), 1600)
  }, { bubble, file })
  const r = await driver.waitVideo(page.url(), 15000)
  assert.equal(r.videoStatus, 'ready')
  assert.equal(r.linkRetry, false)
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1, 0])
})

test('a delayed upload card wins over silent recovery and preserves the original send', async () => {
  await seed()
  await page.evaluate(({ bubble, approval, file }) => {
    window.addReply(bubble)
    setTimeout(() => {
      document.body.insertAdjacentHTML('beforeend', approval)
      document.querySelector('[data-hatch-approval-primary-action]').onclick = () => {
        window.addReply('<a href="/files/' + file + '">MP4</a>')
      }
    }, 1300)
  }, { bubble, approval, file })
  const r = await driver.waitVideo(page.url(), 15000)
  assert.equal(r.videoStatus, 'ready')
  assert.equal(r.continued, true)
  assert.equal(r.linkRetry, false)
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1, 1])
})

test('a timeout before link recovery resumes once and stops at a draft', async () => {
  await seed()
  await page.evaluate(html => window.addReply(html), bubble)
  const timed = await driver.waitVideo(page.url(), 500)
  assert.equal(timed.timedOut, true)
  await page.locator('textarea').fill('keep this draft')
  const r = await driver.waitVideo(page.url(), 16000)
  assert.equal(r.videoStatus, 'link_missing')
  assert.equal(await page.locator('textarea').inputValue(), 'keep this draft')
  const follow = await driver.chat(followUp, { video: true, timeoutMs: 3000 })
  assert.equal(follow.videoStatus, 'not_sent')
  assert.equal(await page.locator('textarea').inputValue(), 'keep this draft')
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1, 0])
})

test('silent recovery requires a stable eligible clip and never repeats an upload approval', async () => {
  await seed()
  await page.evaluate(html => window.addReply(html), bubble)
  assert.equal((await watch()).canRetryLink, true)
  for (const options of [{ allowLink: false }, { continued: true }, { expanded: true }, { approvalSeen: true }]) {
    assert.ok(!(await watch(options)).canRetryLink)
  }
  await page.evaluate(() => document.querySelector('[data-hatch-composer-root]').setAttribute('aria-busy', 'true'))
  assert.ok(!(await watch()).canRetryLink)
  await page.evaluate(() => document.querySelector('[data-hatch-composer-root]').removeAttribute('aria-busy'))
  for (const extra of ['Upload denied.', 'Keep private.', '<a href="/files/other.mp4">Other</a>', bubble.replace('boat', 'another')]) {
    await page.evaluate(html => window.addReply(html), extra)
    assert.ok(!(await watch()).canRetryLink)
    await page.evaluate(() => document.querySelector('main').lastElementChild.remove())
  }
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1, 0])
})

test('no link recovery for a private, denied or ambiguous request, and no draft loss', async () => {
  await seed()
  await page.evaluate(({bubble,interrupted})=>{
    window.addReply(bubble)
    window.addReply(interrupted+' Access was denied.')
  },{bubble,interrupted})
  assert.equal((await watch()).canRetryLink,false)
  await page.evaluate(msg=>{ document.querySelector('main').lastElementChild.innerText=msg },interrupted)
  assert.equal((await watch({allowLink:false})).canRetryLink,false)
  await page.locator('textarea').fill('unsent draft')
  const r = await driver.waitVideo(page.url(),9000)
  assert.equal(r.videoStatus,'upload_interrupted')
  assert.equal(await page.locator('textarea').inputValue(),'unsent draft')
  await page.evaluate(html=>window.addReply(html),bubble.replace('boat','other')+interrupted)
  assert.equal((await watch()).canRetryLink,false)
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1,0])
})

test('a reply still streaming, a private request, or a file selected for upload cannot start a retry', async () => {
  await seed()
  await page.evaluate(({bubble,interrupted}) => {
    window.addReply(bubble)
    window.addReply(interrupted)
    document.body.insertAdjacentHTML('beforeend','<button data-testid="hatch-composer-stop-button">Stop</button>')
  }, {bubble,interrupted})
  assert.equal((await watch()).videoStatus,'pending')
  await page.locator(SELECTORS.stopButton).evaluate(el=>el.remove())
  assert.equal((await watch({allowLink:false})).canRetryLink,false)
  await page.locator(SELECTORS.composerRoot).evaluate(el=>el.insertAdjacentHTML('beforeend','<input type="file">'))
  await page.locator(SELECTORS.fileInput).setInputFiles({name:'draft.txt',mimeType:'text/plain',buffer:Buffer.from('draft')})
  assert.equal((await driver.waitVideo(page.url(),9000)).videoStatus,'upload_interrupted')
  assert.deepEqual(await page.evaluate(() => [window.sends, window.clicks]), [1,0])
})
