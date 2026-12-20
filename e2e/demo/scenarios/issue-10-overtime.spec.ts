import { test, expect } from '../fixtures';

test('思考・発表・同票・ラスト1答から延長の中央越えで自動決着', async ({ demo }) => {
  const { mc, projection } = demo.pages;
  const match = await demo.createMatch({
    topic: '思わず押し返したくなる一言', redMembers: ['赤一', '赤二'], blueMembers: ['青一', '青二'],
    edgeToEdgeSeconds: 120, timeLimitMinutes: 1,
  });
  await demo.joinAudience(match);
  await demo.startMatch();
  for (const page of [mc, projection]) await expect(page.locator('.match-timer')).toHaveText(/0:5/);
  await demo.nominateFirst('red');
  const time = await mc.locator('.match-timer').innerText();
  await demo.hold(1100);
  for (const page of [mc, projection]) await expect(page.locator('.match-timer')).toHaveText(time);
  await expect(projection.locator('.projection__next-writer--blue')).toContainText('青一');
  await demo.completeFirstAnswer();
  await demo.nominate();
  const paused = await mc.locator('.match-timer').innerText();
  await demo.hold(1100);
  for (const page of [mc, projection]) await expect(page.locator('.match-timer')).toHaveText(paused);
  for (const input of await mc.locator('.vote-form input').all()) await input.fill('1');
  await mc.getByRole('button', { name: '票数を確定' }).click();
  await demo.expectState(s => s.phase === 'tie_writing' && s.teams.red.nextRunnerIndex === 1 && s.teams.blue.nextRunnerIndex === 1);
  await expect(mc.locator('.match-timer')).toHaveText('0:08', { timeout: 70000 });
  await demo.nominateFirst('red');
  await demo.completeFirstAnswer();
  await demo.waitForProgress('last');
  await expect(mc.locator('.match-timer')).toHaveText('0:00');
  await demo.nominate();
  await demo.vote('blue');
  await mc.getByRole('button', { name: '運用ツールを有効化' }).click();
  await mc.getByRole('button', { name: 'リハ用 5倍速' }).click();
  await demo.closeVoting();
  await expect(mc.locator('.match-timer')).toHaveText('延長中');
  const end = await demo.waitForProgress('inactive');
  expect(end).toMatchObject({ phase: 'finished', winner: 'blue', matchEndReason: 'time_limit', votingRoundId: 2 });
  expect(end.movement.status === 'frozen' && end.movement.position < 50).toBe(true);
  for (const page of [mc, projection]) await expect(page.locator('.match-timer')).toHaveText('0:00');
});
