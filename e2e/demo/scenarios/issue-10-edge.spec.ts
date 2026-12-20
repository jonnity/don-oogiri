import { test, expect } from '../fixtures';

test('左端から手入力で確認・取消・確定', async ({ demo }) => {
  const { mc } = demo.pages;
  const match = await demo.createMatch({
    topic: '最後の一言', redMembers: ['赤一'], blueMembers: ['青一'],
    edgeToEdgeSeconds: 10, timeLimitMinutes: null,
  });
  await demo.joinAudience(match);
  await demo.startMatch();
  await demo.nominateFirst('blue');
  await demo.completeFirstAnswer();
  const open = mc.getByRole('button', { name: '勝敗を確定する', exact: true });
  const dialog = mc.getByRole('dialog');
  const confirm = dialog.getByRole('button', { name: 'この結果で確定' });
  const edge = await demo.waitForProgress('last');
  expect(edge.movement).toEqual({ status: 'frozen', position: 0 });
  for (const page of [mc, demo.pages.projection]) await expect(page.locator('.match-timer')).toHaveCount(0);
  await demo.nominate();
  await mc.locator('.vote-form input').last().fill('1');
  await mc.getByRole('button', { name: '票数を確定' }).click();
  await demo.expectState({ phase: 'decision', winner: null });
  await mc.reload();
  await expect(open).toBeEnabled();
  await open.click();
  await dialog.getByRole('button', { name: '戻る' }).click();
  await expect(open).toBeFocused();
  await open.click();
  await expect(dialog.getByRole('button', { name: '戻る' })).toBeFocused();
  await expect(dialog).toContainText('青の勝ち');
  await confirm.click();
  await demo.expectState({ phase: 'finished', winner: 'blue', votingRoundId: 1 });
});
