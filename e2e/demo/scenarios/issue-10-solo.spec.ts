import { test, expect } from '../fixtures';

test('時間切れから投票なしで裁定', async ({ demo }) => {
  const { mc } = demo.pages;
  const match = await demo.createMatch({
    topic: '最後の一言', redMembers: ['赤一'], blueMembers: ['青一'],
    edgeToEdgeSeconds: 120, timeLimitMinutes: 1,
  });
  await demo.joinAudience(match);
  await demo.startMatch();
  await demo.waitForProgress('lastChoose');
  await demo.nominateFirst('red');
  await demo.completeFirstAnswer();
  const open = mc.getByRole('button', { name: '勝敗を確定する', exact: true });
  const dialog = mc.getByRole('dialog');
  const confirm = dialog.getByRole('button', { name: 'この結果で確定' });
  await open.click();
  await expect(dialog.getByRole('button', { name: '戻る' })).toBeFocused();
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('radio', { name: /赤の勝ち/ }).check();
  await confirm.click();
  await demo.expectState({ phase: 'finished', winner: 'red', votingRoundId: 0 });
});
