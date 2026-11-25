"""Run after npm run build. Requires Python Playwright and a Chromium browser."""
import asyncio
import json
import os
import socket
import subprocess
from pathlib import Path

from playwright.async_api import async_playwright, expect


ROOT = Path(__file__).resolve().parents[3]
FIXTURE = """
import { preview } from 'vite';
import { loadConfig } from '@pixel-net-cafe/config';
import { createServer } from './apps/server/dist/app.js';
const host = '127.0.0.1', port = Number(process.argv[1]);
const front = 'http://' + host + ':' + port;
const { app } = await createServer({ config: { ...loadConfig({}), dbPath: ':memory:',
  allowedOrigins: [front], workerMode: 'disabled', codexWatchMode: 'auto',
  codexHome: 'apps/web/test', codexWatchPollMs: 60000, quotaMode: 'disabled' } });
const api = await app.listen({ host, port: 0 });
await preview({ root: 'apps/web', configFile: false, logLevel: 'error', preview: {
  host, port, strictPort: true, proxy: { '/api': { target: api, changeOrigin: true },
    '/ws': { target: api, changeOrigin: true, ws: true } } } });
console.log(JSON.stringify({ api, front }));
"""


async def run():
    with socket.socket() as port:
        port.bind(('127.0.0.1', 0))
        front_port = port.getsockname()[1]
    fixture = await asyncio.create_subprocess_exec(
        'node', '--input-type=module', '-e', FIXTURE, str(front_port), cwd=ROOT,
        stdout=asyncio.subprocess.PIPE, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    try:
        urls = json.loads(await asyncio.wait_for(fixture.stdout.readline(), timeout=20))
        async with async_playwright() as pw:
            browser = await pw.chromium.launch(headless=True, channel=os.getenv('PLAYWRIGHT_CHANNEL'))
            try:
                tasks = await browser.new_page()
                api = tasks.request

                async def post(path, body):
                    response = await api.post(urls['api'] + '/api/external-runs/' + path, data=body)
                    assert response.ok, await response.text()
                    return await response.json()

                async def start(title, goal='浏览器回归'):
                    return await post('start', {'title': title, 'commanderGoal': goal})

                historical = '此前已归档的任务'
                active = '正在验收的任务'
                previous = (await start(historical))['taskId']
                await post(previous + '/finish', {'status': 'completed'})
                current = (await start(active))['taskId']
                await tasks.goto(urls['front'], wait_until='networkidle')
                history = await browser.new_page()
                await history.goto(urls['front'], wait_until='networkidle')
                await expect(tasks.get_by_role('button', name='GPT 子母代理监听中，立即扫描')).to_be_enabled()
                await tasks.get_by_role('button', name='自动开房切换为全部会话').click()
                await expect(history.get_by_role('button', name='GPT 全量监听中，立即扫描')).to_be_enabled()
                await history.get_by_role('button', name='自动开房切换为仅子母代理').click()
                await expect(tasks.get_by_role('button', name='GPT 子母代理监听中，立即扫描')).to_be_enabled()
                print('PASS: auto-room policy switches both ways across two connected room bars')
                await history.get_by_role('button', name='历史记录', exact=True).click()
                session = history.locator('.session-item').filter(has_text=active)
                await expect(session).to_contain_text('活动中')

                # Hold an older list response until the terminal delta has triggered a fresh read.
                held, release = asyncio.Event(), asyncio.Event()
                async def delay_first(route):
                    if held.is_set():
                        await route.continue_()
                    else:
                        held.set()
                        await release.wait()
                        await route.fulfill(json=[])

                await tasks.route('**/api/tasks', delay_first)
                await tasks.get_by_role('button', name='任务中心', exact=True).click()
                await asyncio.wait_for(held.wait(), timeout=5)
                await tasks.get_by_role('button', name='已完成', exact=True).click()
                await post(current + '/finish', {'status': 'completed'})
                await expect(tasks.get_by_text(active, exact=True)).to_be_visible()
                archived_row = tasks.get_by_text(historical, exact=True)
                await expect(archived_row).to_be_visible()
                await expect(session).to_contain_text('已完成')
                async with tasks.expect_request_finished(predicate=lambda req: req.url.endswith('/api/tasks')):
                    release.set()
                await tasks.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
                await expect(archived_row).to_be_visible()
                await session.click()
                await expect(history.locator('.replay-tasks')).to_contain_text(active + ' · 已完成')
                await tasks.locator('.task-row').filter(has_text=active).get_by_role('button', name='打开工作台').click()
                await expect(tasks.locator('.work-identity')).to_contain_text('席位已释放')
                await expect(tasks.locator('.work-identity')).to_contain_text('已完成')
                await tasks.keyboard.press('0')
                await expect(tasks.locator('.commander-goal')).to_contain_text('2/2')
                await expect(tasks.locator('.commander-goal')).to_contain_text('最近完成')
                async with tasks.expect_websocket(predicate=lambda ws: 'lastSequence=' in ws.url):
                    await tasks.evaluate("window.dispatchEvent(new Event('online'))")
                await expect(tasks.locator('.commander-goal')).to_contain_text('2/2')
                await expect(tasks.locator('.commander-goal')).to_contain_text('最近完成')

                settings = await api.put(urls['api'] + '/api/settings/runtime', data={'maxConcurrency': 1})
                assert settings.ok, await settings.text()
                seated = await start('在席任务', '新一轮')
                overflow = await start('无席位任务', '新一轮')
                assert seated['seatId'] and overflow['seatId'] is None
                await expect(tasks.locator('.commander-goal')).to_contain_text('0/2')
                await expect(tasks.locator('.commander-goal')).to_contain_text('当前目标')
                canvas = tasks.get_by_role('img', name='等距像素网吧场景')
                await expect(canvas).to_be_visible()
                bounds = await canvas.bounding_box()
                await canvas.hover(position={'x': bounds['width'] / 2 + 10, 'y': bounds['height'] / 2 - 30})
                hover = tasks.locator('.hover-card.visible')
                await expect(hover).to_contain_text('运行 2 / 排队 0 / 待审批 0')
                await post(seated['taskId'] + '/finish', {'status': 'completed'})
                await expect(hover).to_contain_text('运行 1 / 排队 0 / 待审批 0')
                bar = hover.locator('progress')
                await expect(bar).to_have_attribute('value', '1')
                running_color = await bar.evaluate('bar => getComputedStyle(bar).color')
                await post(overflow['taskId'] + '/finish', {'status': 'completed'})
                await expect(hover).to_contain_text('运行 0 / 排队 0 / 待审批 0')
                await expect(hover).to_contain_text('最近完成')
                await expect(hover.locator('.goal-progress.completed progress')).to_have_attribute('value', '2')
                assert await bar.evaluate('bar => getComputedStyle(bar).color') != running_color
                await expect(tasks.locator('.commander-goal')).to_contain_text('2/2')
                print('PASS: history, reconnect, new goal, live hover counts (including seatless work), and completed goal')

                await tasks.get_by_role('button', name='开新房间', exact=True).click()
                form = tasks.get_by_role('dialog', name='开新房间')
                await form.get_by_label('推理强度').fill('high')
                await form.get_by_label('老板类型').select_option('gemini')
                await expect(form.get_by_label('推理强度')).to_have_count(0)
                await form.get_by_label('老板类型').select_option('codex')
                await expect(form.get_by_label('推理强度')).to_be_visible()
                await form.get_by_label('房间名').fill('夜班终端')
                await form.get_by_label('并发工位').fill('2')
                await form.get_by_role('button', name='创建房间').click()
                night_tab = tasks.get_by_role('navigation', name='房间切换').get_by_role('button', name='夜班终端', exact=False)
                await expect(night_tab).to_have_attribute('aria-pressed', 'true')
                await expect(tasks.locator('.work-identity')).to_have_count(0)
                await tasks.get_by_title('打开店长工作台').click()
                await expect(tasks.locator('.work-identity')).to_contain_text('GPT Commander')
                gpt_portrait = await tasks.locator('.work-identity .avatar').get_attribute('src')
                await tasks.get_by_role('button', name='修改目标', exact=True).click()
                await tasks.get_by_role('textbox', name='新目标').fill('核对夜班日志')
                await tasks.get_by_role('button', name='保存目标').click()
                await expect(tasks.locator('.commander-goal')).to_contain_text('核对夜班日志')
                await tasks.reload(wait_until='networkidle')
                await expect(night_tab).to_have_attribute('aria-pressed', 'true')
                main_tab = tasks.get_by_role('navigation', name='房间切换').get_by_role('button', name='Gemini 主店', exact=False)
                await main_tab.click()
                await tasks.get_by_title('打开店长工作台').click()
                await expect(tasks.locator('.work-identity')).to_contain_text('Gemini Commander')
                assert gpt_portrait != await tasks.locator('.work-identity .avatar').get_attribute('src')
                await expect(tasks.locator('.commander-goal')).not_to_contain_text('核对夜班日志')
                await night_tab.click()

                # Hold the main room's scan response while the other client archives the night room.
                scan = history.get_by_role('button', name='立即扫描', exact=False)
                other_night_tab = history.get_by_role('navigation', name='房间切换').get_by_role('button', name='夜班终端', exact=False)
                await expect(other_night_tab).to_be_visible()
                directory_held, release_directory = asyncio.Event(), asyncio.Event()
                async def delay_directory(route):
                    response = await route.fetch()
                    rooms = await response.json()
                    assert any(room['name'] == '夜班终端' for room in rooms)
                    directory_held.set()
                    await release_directory.wait()
                    await route.fulfill(response=response)

                await history.route('**/api/rooms', delay_directory)
                await scan.click()
                await asyncio.wait_for(directory_held.wait(), timeout=5)
                await tasks.get_by_role('button', name='归档房间', exact=True).click()
                await tasks.get_by_role('dialog', name='归档房间').get_by_role('button', name='归档房间').click()
                await expect(main_tab).to_have_attribute('aria-pressed', 'true')
                await expect(night_tab).to_have_count(0)
                await expect(other_night_tab).to_have_count(0)
                release_directory.set()
                await expect(scan).to_be_enabled()
                await expect(other_night_tab).to_have_count(0)
                print('PASS: create, switch, persist, isolate goals, render distinct portraits, and archive rooms')
                print('PASS: delayed scan response cannot restore the room archived over WebSocket')
            finally:
                await browser.close()
    finally:
        if fixture.returncode is None:
            fixture.terminate()
        await fixture.wait()


if __name__ == '__main__':
    asyncio.run(run())
