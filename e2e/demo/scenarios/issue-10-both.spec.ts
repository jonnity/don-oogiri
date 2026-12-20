import { test, expect } from '../fixtures';

test('時間切れ後の追加指名と投票変更', async ({ demo }) => {
  const { mc } = demo.pages;
  const match = await demo.createMatch({
    topic: '最後の一言', redMembers: ['赤一'], blueMembers: ['青一'],
    edgeToEdgeSeconds: 120, timeLimitMinutes: 1,
  });
  await demo.joinAudience(match);
  await demo.startMatch();
  await demo.waitForProgress('lastChoose');
  await demo.nominateFirst('blue');
  await demo.completeFirstAnswer();
  const open = mc.getByRole('button', { name: '勝敗を確定する', exact: true });
  const dialog = mc.getByRole('dialog');
  const confirm = dialog.getByRole('button', { name: 'この結果で確定' });
  await open.click();
  await mc.keyboard.press('Escape');
  await expect(open).toBeFocused();
  await demo.nominate();
  await demo.vote('red');
  await demo.changeVote('blue');
  await demo.closeVoting();
  await demo.expectState({ phase: 'decision', winner: null });
  await open.click();
  await expect(dialog.getByRole('button', { name: '戻る' })).toBeFocused();
  await expect(dialog).toContainText('青の勝ち');
  await confirm.click();
  await demo.expectState({ phase: 'finished', winner: 'blue', votingRoundId: 1 });
});
