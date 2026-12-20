import { expect } from '@playwright/test';
import { test } from '../fixtures';

// デモのサーバーは wrangler dev（--var なし）なので、実サーバーのままでは「不明」表示になる。
// ok・error の表示は GET / の応答を差し替えて見せる（この spec のテスト名にも明記）。
test('接続設定画面の「接続先サーバーの版」: 実サーバーは不明、ok と error は GET / の応答を差し替えて確認する', async ({ demo }) => {
  const mc = demo.pages.mc;
  const line = mc.locator('.connection-settings__server-version');
  const open = async () => {
    await mc.getByRole('button', { name: '接続設定を変更' }).click();
    await expect(mc.getByRole('heading', { name: '接続設定' })).toBeVisible();
  };
  const sweep = async (state: string) => {
    // viewport x 状態の実測: 入力欄・ボタンが横にずれず、1行が重ならないこと
    for (const width of [1120, 800, 480]) {
      await mc.setViewportSize({ width, height: 1040 });
      const input = await mc.locator('input[type=url]').first().boundingBox();
      const label = await line.boundingBox();
      const save = await mc.getByRole('button', { name: '保存' }).boundingBox();
      expect(input && label && save).toBeTruthy();
      expect(label!.y).toBeGreaterThanOrEqual(input!.y + input!.height - 1);
      expect(label!.x + label!.width).toBeLessThanOrEqual(width);
      expect(save!.x + save!.width).toBeLessThanOrEqual(width);
      console.log(`SWEEP ${state} w=${width} input.x=${input!.x} input.w=${input!.width} line.h=${label!.height} save.x=${save!.x}`);
    }
    await mc.setViewportSize({ width: 1120, height: 1040 });
  };
  const cancel = async () => { await mc.getByRole('button', { name: 'キャンセル' }).click(); };

  await open();
  await expect(line).toContainText('接続先サーバーの版: 不明（版を返さないサーバー）');
  await sweep('unknown');
  await demo.hold(1500);
  await cancel();

  const isInfo = (url: URL) => new URL(mc.url()).origin !== url.origin && url.pathname === '/';
  await mc.route(isInfo, route => route.request().resourceType() === 'fetch'
    ? route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"name":"don-oogiri-server","status":"ok","version":"abc1234","endpoints":[]}' })
    : route.fallback());
  await open();
  await expect(line).toContainText('接続先サーバーの版: abc1234');
  await sweep('ok');
  await demo.hold(1500);

  await cancel();

  await mc.unroute(isInfo);
  await mc.route(isInfo, route => route.request().resourceType() === 'fetch' ? route.abort() : route.fallback());
  await open();
  await expect(line).toContainText('接続先サーバーの版: 取得できませんでした');
  await sweep('error');
  await demo.hold(1500);
  await cancel();
});
