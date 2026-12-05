const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const CHIPS_FILE = path.join(DATA_DIR, 'chips.json');
const BONUS_COOLDOWN_MS = 3 * 60 * 1000;
const BONUS_AMOUNT = 500;

const HORSES = [
  { no: 1, name: '번개', odds: 2.2, style: '초반 스피드형' },
  { no: 2, name: '황금발', odds: 2.8, style: '균형 잡힌 주력' },
  { no: 3, name: '흑풍', odds: 3.5, style: '후반 스퍼트형' },
  { no: 4, name: '은하수', odds: 4.5, style: '중반 추월형' },
  { no: 5, name: '태풍', odds: 6.0, style: '기복 큰 한방형' },
  { no: 6, name: '다크호스', odds: 8.5, style: '대박 복병마' }
];

const RPS_CHOICES = ['rock', 'paper', 'scissors'];

/* ==================== 칩 저장 헬퍼 ==================== */
function loadSavedChips() {
  try {
    if (!fs.existsSync(CHIPS_FILE)) return {};
    const raw = fs.readFileSync(CHIPS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

let savedChipsMap = loadSavedChips();
let saveTimer = null;

function flushChipsFile() {
  saveTimer = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CHIPS_FILE, JSON.stringify(savedChipsMap, null, 2), 'utf8');
  } catch (err) {
    console.error('칩 저장 실패:', err.message);
  }
}

function saveChipsForName(name, chips) {
  if (!name) return;
  savedChipsMap[name] = Math.max(0, Math.floor(Number(chips) || 0));
  if (!saveTimer) {
    saveTimer = setTimeout(flushChipsFile, 1500);
  }
}

const players = new Map();
const clients = new Set();

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function broadcast(obj) {
  const raw = JSON.stringify(obj);
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(raw);
  }
}

function syncPlayerChips(p) {
  if (!p) return;
  p.chips = Math.max(0, Math.floor(Number(p.chips) || 0));
  saveChipsForName(p.name, p.chips);
  if (p.ws && p.ws.readyState === 1) {
    send(p.ws, { t: 'chips', chips: p.chips });
  }
}

function getBonusInfo(player) {
  const now = Date.now();
  const elapsed = now - (player.lastBonusAt || 0);
  const remainMs = Math.max(0, BONUS_COOLDOWN_MS - elapsed);
  return {
    canClaim: remainMs === 0,
    remainSec: Math.ceil(remainMs / 1000),
    amount: BONUS_AMOUNT
  };
}

function broadcastRanking() {
  const sorted = [...players.values()]
    .filter(p => p.joined)
    .sort((a, b) => b.chips - a.chips)
    .slice(0, 20);

  for (const ws of clients) {
    if (ws.readyState !== 1) continue;
    const myId = ws.playerId;
    send(ws, {
      t: 'ranking',
      list: sorted.map(p => ({
        name: p.name,
        chips: p.chips,
        isMe: p.id === myId
      }))
    });
  }
}

/* ==================== 바카라 ==================== */
const baccarat = {
  phase: 'bet',
  timer: 15,
  history: [],
  bets: new Map(),
  lastRound: null,
  pendingSettlement: null
};

function getBaccaratPublicBets() {
  const list = [];
  for (const [pid, bset] of baccarat.bets.entries()) {
    const p = players.get(pid);
    const name = p?.name || 'Player';
    for (const side of ['player', 'tie', 'banker']) {
      if ((bset[side] || 0) > 0) {
        list.push({ name, btype: side, amount: bset[side] });
      }
    }
  }
  return list;
}

function broadcastBaccaratBets() {
  broadcast({ t: 'baccarat_bets_state', bets: getBaccaratPublicBets() });
}

function drawBacCard() {
  return Math.floor(Math.random() * 13) + 1;
}

function bacVal(c) {
  return c === 1 ? 1 : c >= 10 ? 0 : c;
}

function handTotal(cards) {
  return cards.reduce((s, c) => s + bacVal(c), 0) % 10;
}

function prepareBaccaratRound() {
  const pCards = [drawBacCard(), drawBacCard()];
  const bCards = [drawBacCard(), drawBacCard()];

  let pScore = handTotal(pCards);
  let bScore = handTotal(bCards);
  const natural = pScore >= 8 || bScore >= 8;

  if (!natural) {
    let pThird = null;
    if (pScore <= 5) {
      pThird = drawBacCard();
      pCards.push(pThird);
      pScore = handTotal(pCards);
    }

    if (pThird === null) {
      if (bScore <= 5) {
        bCards.push(drawBacCard());
        bScore = handTotal(bCards);
      }
    } else {
      const v3 = bacVal(pThird);
      let drawBanker = false;
      if (bScore <= 2) drawBanker = true;
      else if (bScore === 3 && v3 !== 8) drawBanker = true;
      else if (bScore === 4 && v3 >= 2 && v3 <= 7) drawBanker = true;
      else if (bScore === 5 && v3 >= 4 && v3 <= 7) drawBanker = true;
      else if (bScore === 6 && (v3 === 6 || v3 === 7)) drawBanker = true;

      if (drawBanker) {
        bCards.push(drawBacCard());
        bScore = handTotal(bCards);
      }
    }
  }

  const winner = pScore > bScore ? 'player' : bScore > pScore ? 'banker' : 'tie';
  baccarat.lastRound = { player: pCards, banker: bCards, winner, pScore, bScore };

  const payouts = [];
  for (const [pid, bset] of baccarat.bets.entries()) {
    const totalBet = (bset.player || 0) + (bset.tie || 0) + (bset.banker || 0);
    let ret = 0;

    if (winner === 'player' && bset.player > 0) {
      ret += Math.floor(bset.player * 2);
    } else if (winner === 'banker' && bset.banker > 0) {
      ret += Math.floor(bset.banker * 1.95);
    } else if (winner === 'tie') {
      if (bset.tie > 0) ret += Math.floor(bset.tie * 9);
      ret += (bset.player || 0) + (bset.banker || 0);
    }

    payouts.push({ pid, winner, ret, totalBet });
  }

  baccarat.pendingSettlement = { winner, payouts };
  baccarat.bets.clear();
  broadcastBaccaratBets();
}

function settleBaccaratRound() {
  const settlement = baccarat.pendingSettlement;
  if (!settlement) return;

  baccarat.history.push(settlement.winner);

  for (const item of settlement.payouts) {
    const p = players.get(item.pid);
    if (!p) continue;
    if (item.ret > 0) p.chips += item.ret;
    syncPlayerChips(p);
    if (p.ws && p.ws.readyState === 1) {
      send(p.ws, {
        t: 'baccarat_result',
        winner: item.winner,
        ret: item.ret,
        chips: p.chips,
        bet: { amount: item.totalBet }
      });
    }
  }

  baccarat.pendingSettlement = null;
  broadcastRanking();
}

/* ==================== 딜러 가위바위보 ==================== */
const rpsGame = {
  phase: 'bet',
  timer: 12,
  roundNo: 1,
  dealerHand: null,
  entries: new Map(),
  history: []
};

function pickDealerHand() {
  return RPS_CHOICES[Math.floor(Math.random() * RPS_CHOICES.length)];
}

function judgeRps(playerChoice, dealerChoice) {
  if (playerChoice === dealerChoice) return 'draw';
  if (
    (playerChoice === 'rock' && dealerChoice === 'scissors') ||
    (playerChoice === 'paper' && dealerChoice === 'rock') ||
    (playerChoice === 'scissors' && dealerChoice === 'paper')
  ) {
    return 'win';
  }
  return 'lose';
}

function getRpsPublicEntries() {
  const revealChoice = rpsGame.phase === 'result';
  const list = [];
  for (const e of rpsGame.entries.values()) {
    list.push({
      name: e.name,
      amount: e.amount,
      ready: true,
      choice: revealChoice ? e.choice : null,
      outcome: revealChoice ? e.outcome : null,
      ret: revealChoice ? e.ret : 0
    });
  }
  return list;
}

function getRpsPublicState() {
  return {
    phase: rpsGame.phase,
    timer: rpsGame.timer,
    roundNo: rpsGame.roundNo,
    dealerHand: rpsGame.phase === 'result' ? rpsGame.dealerHand : null,
    entries: getRpsPublicEntries(),
    history: rpsGame.history.slice(-12)
  };
}

function settleRpsRound() {
  const dealerHand = pickDealerHand();
  rpsGame.dealerHand = dealerHand;
  rpsGame.history.push(dealerHand);

  for (const [pid, e] of rpsGame.entries.entries()) {
    const p = players.get(pid);
    const outcome = judgeRps(e.choice, dealerHand);
    let ret = 0;
    if (outcome === 'win') ret = e.amount * 2;
    else if (outcome === 'draw') ret = e.amount;

    e.outcome = outcome;
    e.ret = ret;

    if (p) {
      if (ret > 0) p.chips += ret;
      syncPlayerChips(p);
      if (p.ws && p.ws.readyState === 1) {
        send(p.ws, {
          t: 'rps_result',
          roundNo: rpsGame.roundNo,
          choice: e.choice,
          dealerHand,
          outcome,
          betAmount: e.amount,
          ret,
          chips: p.chips
        });
      }
    }
  }

  broadcastRanking();
}

/* ==================== 공용 실시간 경마 ==================== */
const horseRace = {
  phase: 'bet',
  timer: 15,
  roundNo: 1,
  positions: [0, 0, 0, 0, 0, 0],
  winner: null,
  bets: new Map(),
  history: []
};

function pickWeightedHorse() {
  const weights = HORSES.map(h => 100 / h.odds);
  const total = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < HORSES.length; i++) {
    r -= weights[i];
    if (r <= 0) return HORSES[i];
  }
  return HORSES[0];
}

function getHorsePublicBets() {
  const list = [];
  for (const b of horseRace.bets.values()) {
    list.push({ name: b.name, horseNo: b.horseNo, amount: b.amount });
  }
  return list;
}

function getHorsePublicState() {
  return {
    phase: horseRace.phase,
    timer: horseRace.timer,
    roundNo: horseRace.roundNo,
    positions: horseRace.positions,
    winner: horseRace.winner,
    publicBets: getHorsePublicBets(),
    history: horseRace.history.slice(-10)
  };
}

function stepHorsePositions(isFinalTick) {
  const winNo = horseRace.winner ? horseRace.winner.no : 1;
  const winIdx = HORSES.findIndex(h => h.no === winNo);
  const elapsed = Math.max(0, 8 - horseRace.timer);
  const ratio = Math.min(1, elapsed / 8);

  horseRace.positions = horseRace.positions.map((pos, idx) => {
    let step = 4.5 + Math.random() * 8.5;
    if (idx === winIdx && ratio > 0.45) step += 5.5;
    else if (ratio > 0.72 && idx !== winIdx) step *= 0.72;
    if (isFinalTick) return idx === winIdx ? 92 : Math.min(86, pos + step * 0.35);
    return Math.min(89, pos + step);
  });
}

function settleHorseRace() {
  const winner = horseRace.winner;
  if (winner) {
    horseRace.history.push({ roundNo: horseRace.roundNo, no: winner.no, name: winner.name });
  }

  for (const [pid, b] of horseRace.bets.entries()) {
    const p = players.get(pid);
    if (!p) continue;
    const isWin = winner && b.horseNo === winner.no;
    const ret = isWin ? Math.round(b.amount * winner.odds) : 0;
    if (ret > 0) p.chips += ret;
    syncPlayerChips(p);

    if (p.ws && p.ws.readyState === 1) {
      send(p.ws, {
        t: 'horse_result',
        roundNo: horseRace.roundNo,
        winner,
        betHorseNo: b.horseNo,
        betAmount: b.amount,
        ret,
        chips: p.chips
      });
    }
  }

  horseRace.bets.clear();
  broadcastRanking();
}

/* ==================== 크래시 ==================== */
const crashGame = {
  phase: 'bet',
  timer: 8,
  roundNo: 1,
  mult: 0.8,
  crashAt: 1.5,
  bets: new Map(),
  history: []
};

function randRangeTenths(minTenths, maxTenths) {
  const t = minTenths + Math.floor(Math.random() * (maxTenths - minTenths + 1));
  return Number((t / 10).toFixed(1));
}

function pickCrashPoint() {
  const r = Math.random();
  if (r < 0.35) return randRangeTenths(8, 12);
  if (r < 0.75) return randRangeTenths(13, 25);
  if (r < 0.93) return randRangeTenths(26, 50);
  return randRangeTenths(51, 100);
}

function getCrashPublicBets() {
  const list = [];
  for (const b of crashGame.bets.values()) {
    list.push({ name: b.name, amount: b.amount, cashedOutAt: b.cashedOutAt, payout: b.payout });
  }
  return list;
}

function getCrashPublicState() {
  return {
    phase: crashGame.phase,
    timer: crashGame.timer,
    roundNo: crashGame.roundNo,
    mult: crashGame.mult,
    crashAt: crashGame.phase === 'crashed' ? crashGame.crashAt : null,
    bets: getCrashPublicBets(),
    history: crashGame.history.slice(-12)
  };
}

function triggerCrashEnd() {
  crashGame.phase = 'crashed';
  crashGame.timer = 3;
  crashGame.history.push(crashGame.crashAt);

  for (const [pid, b] of crashGame.bets.entries()) {
    const p = players.get(pid);
    if (!p || b.cashedOutAt !== null) continue;
    if (p.ws && p.ws.readyState === 1) {
      send(p.ws, {
        t: 'crash_bust',
        roundNo: crashGame.roundNo,
        crashAt: crashGame.crashAt,
        amount: b.amount
      });
    }
  }

  broadcast({ t: 'crash_state', ...getCrashPublicState() });
}

/* ==================== 오리지날 포커 (6인석) ==================== */
const POKER_SEATS = 6;
const SB_AMOUNT = 10;
const BB_AMOUNT = 20;
const TURN_SECONDS = 20;
const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

function rankName(r) {
  if (r === 14) return 'A';
  if (r === 13) return 'K';
  if (r === 12) return 'Q';
  if (r === 11) return 'J';
  return String(r);
}

function createShuffledDeck() {
  const deck = [];
  for (const s of SUITS) {
    for (const r of RANKS) deck.push({ r, s });
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function evalFiveCards(cards) {
  const ranksDesc = cards.map(c => c.r).sort((a, b) => b - a);
  const suits = cards.map(c => c.s);
  const isFlush = suits.every(s => s === suits[0]);

  const counts = new Map();
  for (const c of cards) counts.set(c.r, (counts.get(c.r) || 0) + 1);

  const uniqueDesc = [...counts.keys()].sort((a, b) => b - a);
  let isStraight = false;
  let straightTop = 0;

  if (uniqueDesc.length === 5) {
    if (uniqueDesc[0] - uniqueDesc[4] === 4) {
      isStraight = true;
      straightTop = uniqueDesc[0];
    } else if (
      uniqueDesc[0] === 14 &&
      uniqueDesc[1] === 5 &&
      uniqueDesc[2] === 4 &&
      uniqueDesc[3] === 3 &&
      uniqueDesc[4] === 2
    ) {
      isStraight = true;
      straightTop = 5;
    }
  }

  const groups = [...counts.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return b[0] - a[0];
  });

  if (isFlush && isStraight && straightTop === 14) return { cat: 9, tie: [14], label: '로열 스트레이트 플러시' };
  if (isFlush && isStraight) return { cat: 8, tie: [straightTop], label: `${rankName(straightTop)} 하이 스트레이트 플러시` };
  if (groups[0][1] === 4) return { cat: 7, tie: [groups[0][0], groups[1][0]], label: `포카드 (${rankName(groups[0][0])})` };
  if (groups[0][1] === 3 && groups[1][1] === 2) return { cat: 6, tie: [groups[0][0], groups[1][0]], label: `풀하우스 (${rankName(groups[0][0])} 풀 ${rankName(groups[1][0])})` };
  if (isFlush) return { cat: 5, tie: ranksDesc, label: `${rankName(ranksDesc[0])} 하이 플러시` };
  if (isStraight) return { cat: 4, tie: [straightTop], label: `${rankName(straightTop)} 하이 스트레이트` };
  if (groups[0][1] === 3) return { cat: 3, tie: [groups[0][0], ...groups.slice(1).map(g => g[0])], label: `트리플 (${rankName(groups[0][0])})` };
  if (groups[0][1] === 2 && groups[1][1] === 2) {
    const hiPair = Math.max(groups[0][0], groups[1][0]);
    const loPair = Math.min(groups[0][0], groups[1][0]);
    return { cat: 2, tie: [hiPair, loPair, groups[2][0]], label: `투페어 (${rankName(hiPair)}·${rankName(loPair)})` };
  }
  if (groups[0][1] === 2) return { cat: 1, tie: [groups[0][0], ...groups.slice(1).map(g => g[0])], label: `원페어 (${rankName(groups[0][0])})` };
  return { cat: 0, tie: ranksDesc, label: `하이카드 (${rankName(ranksDesc[0])})` };
}

function compareHandScore(a, b) {
  if (a.cat !== b.cat) return a.cat - b.cat;
  const len = Math.max(a.tie.length, b.tie.length);
  for (let i = 0; i < len; i++) {
    const va = a.tie[i] || 0;
    const vb = b.tie[i] || 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

function getCombinations5(cards) {
  const res = [];
  const n = cards.length;
  for (let a = 0; a < n - 4; a++) {
    for (let b = a + 1; b < n - 3; b++) {
      for (let c = b + 1; c < n - 2; c++) {
        for (let d = c + 1; d < n - 1; d++) {
          for (let e = d + 1; e < n; e++) {
            res.push([cards[a], cards[b], cards[c], cards[d], cards[e]]);
          }
        }
      }
    }
  }
  return res;
}

function evaluateBestPokerHand(holeCards, communityCards) {
  const pool = [...(holeCards || []), ...(communityCards || [])];
  if (pool.length < 5) {
    const sorted = [...pool].sort((a, b) => b.r - a.r);
    if (sorted.length === 2 && sorted[0].r === sorted[1].r) {
      return { cat: 1, tie: [sorted[0].r], label: `포켓 페어 (${rankName(sorted[0].r)})` };
    }
    return { cat: 0, tie: sorted.map(c => c.r), label: sorted.length ? `하이카드 (${rankName(sorted[0].r)})` : '-' };
  }
  let best = null;
  for (const c5 of getCombinations5(pool)) {
    const score = evalFiveCards(c5);
    if (!best || compareHandScore(score, best) > 0) best = score;
  }
  return best;
}

const pokerTable = {
  phase: 'waiting',
  handNo: 0,
  dealerSeat: -1,
  turnSeat: -1,
  turnTimer: 0,
  currentBet: 0,
  pot: 0,
  deck: [],
  community: [],
  seats: Array.from({ length: POKER_SEATS }, () => null),
  announcement: '빈 자리에 착석하세요! 2명 이상 앉으면 오리지날 포커가 시작됩니다.',
  lastWinners: []
};

function findPlayerSeatIndex(playerId) {
  return pokerTable.seats.findIndex(s => s && s.playerId === playerId);
}

function getSeatedCount() {
  return pokerTable.seats.filter(Boolean).length;
}

function getActiveInHandSeats() {
  return pokerTable.seats
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s && s.inHand && !s.folded);
}

function nextOccupiedSeat(fromIdx) {
  for (let offset = 1; offset <= POKER_SEATS; offset++) {
    const idx = (fromIdx + offset) % POKER_SEATS;
    if (pokerTable.seats[idx]) return idx;
  }
  return -1;
}

function nextActingSeat(fromIdx) {
  for (let offset = 1; offset <= POKER_SEATS; offset++) {
    const idx = (fromIdx + offset) % POKER_SEATS;
    const seat = pokerTable.seats[idx];
    if (seat && seat.inHand && !seat.folded) {
      const p = players.get(seat.playerId);
      if (!p || p.chips <= 0) continue;
      if (!seat.acted || seat.roundBet < pokerTable.currentBet) return idx;
    }
  }
  return -1;
}

function postBlind(seatIdx, amount) {
  const seat = pokerTable.seats[seatIdx];
  const p = players.get(seat.playerId);
  if (!seat || !p) return 0;
  const paid = Math.min(p.chips, amount);
  p.chips -= paid;
  seat.roundBet += paid;
  seat.totalBet += paid;
  pokerTable.pot += paid;
  if (seat.roundBet > pokerTable.currentBet) pokerTable.currentBet = seat.roundBet;
  syncPlayerChips(p);
  return paid;
}

function startPokerHand() {
  const seatedIndices = pokerTable.seats
    .map((s, idx) => (s && (players.get(s.playerId)?.chips || 0) > 0 ? idx : -1))
    .filter(idx => idx !== -1);

  if (seatedIndices.length < 2) {
    pokerTable.phase = 'waiting';
    pokerTable.turnSeat = -1;
    pokerTable.turnTimer = 0;
    pokerTable.community = [];
    pokerTable.pot = 0;
    pokerTable.currentBet = 0;
    pokerTable.announcement = '착석한 칩 보유 인원이 2명 미만입니다. 대기 중...';
    broadcastPokerState();
    return;
  }

  pokerTable.handNo += 1;
  pokerTable.phase = 'preflop';
  pokerTable.deck = createShuffledDeck();
  pokerTable.community = [];
  pokerTable.pot = 0;
  pokerTable.currentBet = 0;
  pokerTable.lastWinners = [];

  pokerTable.dealerSeat = nextOccupiedSeat(pokerTable.dealerSeat);
  if (pokerTable.dealerSeat === -1) pokerTable.dealerSeat = seatedIndices[0];

  for (let i = 0; i < POKER_SEATS; i++) {
    const seat = pokerTable.seats[i];
    if (!seat) continue;
    const p = players.get(seat.playerId);
    const canPlay = Boolean(p && p.chips > 0);
    seat.hand = canPlay ? [pokerTable.deck.pop(), pokerTable.deck.pop()] : [];
    seat.inHand = canPlay;
    seat.folded = false;
    seat.roundBet = 0;
    seat.totalBet = 0;
    seat.acted = false;
  }

  const active = getActiveInHandSeats();
  let sbSeat, bbSeat, firstActor;
  if (active.length === 2) {
    sbSeat = active.find(x => x.idx === pokerTable.dealerSeat)?.idx ?? active[0].idx;
    bbSeat = active.find(x => x.idx !== sbSeat).idx;
    firstActor = sbSeat;
  } else {
    sbSeat = nextOccupiedSeat(pokerTable.dealerSeat);
    while (!pokerTable.seats[sbSeat]?.inHand) sbSeat = nextOccupiedSeat(sbSeat);
    bbSeat = nextOccupiedSeat(sbSeat);
    while (!pokerTable.seats[bbSeat]?.inHand) bbSeat = nextOccupiedSeat(bbSeat);
    firstActor = nextActingSeat(bbSeat);
  }

  postBlind(sbSeat, SB_AMOUNT);
  postBlind(bbSeat, BB_AMOUNT);

  pokerTable.turnSeat = firstActor;
  pokerTable.turnTimer = TURN_SECONDS;
  pokerTable.announcement = `제 ${pokerTable.handNo}핸드 시작! (SB ${SB_AMOUNT} / BB ${BB_AMOUNT}) · ${pokerTable.seats[firstActor]?.name}님 차례`;

  broadcastRanking();
  broadcastPokerState();
}

function awardPotToWinners(winners, reasonText) {
  const totalPot = pokerTable.pot;
  if (totalPot > 0 && winners.length > 0) {
    const share = Math.floor(totalPot / winners.length);
    const rem = totalPot - share * winners.length;
    winners.forEach((wIdx, i) => {
      const seat = pokerTable.seats[wIdx];
      if (!seat) return;
      const p = players.get(seat.playerId);
      const gain = share + (i === 0 ? rem : 0);
      if (p) {
        p.chips += gain;
        syncPlayerChips(p);
      }
      pokerTable.lastWinners.push({ seatIdx: wIdx, name: seat.name, amount: gain, handLabel: seat.evalLabel || '' });
    });
  }

  pokerTable.phase = 'showdown';
  pokerTable.turnSeat = -1;
  pokerTable.turnTimer = 5;
  pokerTable.announcement = reasonText;
  broadcastRanking();
  broadcastPokerState();
}

function finishShowdown() {
  const contenders = getActiveInHandSeats();
  if (contenders.length === 0) return awardPotToWinners([], '핸드 종료');
  if (contenders.length === 1) {
    const only = contenders[0];
    return awardPotToWinners([only.idx], `${only.s.name}님 단독 승리! (+${pokerTable.pot.toLocaleString()}칩)`);
  }

  let bestScore = null;
  let winnerIndices = [];
  for (const { s, idx } of contenders) {
    const score = evaluateBestPokerHand(s.hand, pokerTable.community);
    s.evalLabel = score.label;
    if (!bestScore || compareHandScore(score, bestScore) > 0) {
      bestScore = score;
      winnerIndices = [idx];
    } else if (compareHandScore(score, bestScore) === 0) {
      winnerIndices.push(idx);
    }
  }

  const names = winnerIndices.map(i => pokerTable.seats[i]?.name).join(', ');
  awardPotToWinners(winnerIndices, `${names}님 승리 (${bestScore?.label || ''})! 팟 ${pokerTable.pot.toLocaleString()}칩 획득`);
}

function advancePokerStreetOrShowdown() {
  const contenders = getActiveInHandSeats();
  if (contenders.length <= 1) return finishShowdown();

  const canBetPlayers = contenders.filter(({ s }) => (players.get(s.playerId)?.chips || 0) > 0);

  if (pokerTable.phase === 'preflop') {
    pokerTable.phase = 'flop';
    pokerTable.community.push(pokerTable.deck.pop(), pokerTable.deck.pop(), pokerTable.deck.pop());
  } else if (pokerTable.phase === 'flop') {
    pokerTable.phase = 'turn';
    pokerTable.community.push(pokerTable.deck.pop());
  } else if (pokerTable.phase === 'turn') {
    pokerTable.phase = 'river';
    pokerTable.community.push(pokerTable.deck.pop());
  } else {
    return finishShowdown();
  }

  pokerTable.currentBet = 0;
  for (const { s } of contenders) {
    s.roundBet = 0;
    s.acted = false;
  }

  if (canBetPlayers.length <= 1) {
    while (pokerTable.community.length < 5) pokerTable.community.push(pokerTable.deck.pop());
    return finishShowdown();
  }

  const nextIdx = nextActingSeat(pokerTable.dealerSeat);
  if (nextIdx === -1) return finishShowdown();

  pokerTable.turnSeat = nextIdx;
  pokerTable.turnTimer = TURN_SECONDS;
  const streetKor = pokerTable.phase === 'flop' ? '플랍' : pokerTable.phase === 'turn' ? '턴' : '리버';
  pokerTable.announcement = `${streetKor} 오픈! ${pokerTable.seats[nextIdx]?.name}님 차례`;
  broadcastPokerState();
}

function handlePokerTurnAction(playerId, action, raiseAdd = 0) {
  if (!['preflop', 'flop', 'turn', 'river'].includes(pokerTable.phase)) {
    return { ok: false, msg: '지금은 베팅 차례가 아닙니다.' };
  }
  const seatIdx = findPlayerSeatIndex(playerId);
  if (seatIdx === -1 || seatIdx !== pokerTable.turnSeat) {
    return { ok: false, msg: '내 차례가 아닙니다.' };
  }

  const seat = pokerTable.seats[seatIdx];
  const p = players.get(playerId);
  if (!seat || !p || !seat.inHand || seat.folded) {
    return { ok: false, msg: '참여 중인 핸드가 아닙니다.' };
  }

  const toCall = Math.max(0, pokerTable.currentBet - seat.roundBet);

  if (action === 'fold') {
    seat.folded = true;
    seat.acted = true;
    pokerTable.announcement = `${seat.name}님 폴드`;
  } else if (action === 'check_call') {
    const pay = Math.min(p.chips, toCall);
    p.chips -= pay;
    seat.roundBet += pay;
    seat.totalBet += pay;
    pokerTable.pot += pay;
    seat.acted = true;
    syncPlayerChips(p);
    pokerTable.announcement = pay > 0 ? `${seat.name}님 콜 (${pay.toLocaleString()}칩)` : `${seat.name}님 체크`;
  } else if (action === 'raise') {
    const add = Math.max(BB_AMOUNT, Math.floor(Number(raiseAdd) || BB_AMOUNT));
    const needed = Math.max(0, pokerTable.currentBet + add - seat.roundBet);
    if (needed <= 0 || needed > p.chips) return { ok: false, msg: '레이즈 금액 또는 보유 칩을 확인해 주세요.' };
    p.chips -= needed;
    seat.roundBet += needed;
    seat.totalBet += needed;
    pokerTable.pot += needed;
    if (seat.roundBet > pokerTable.currentBet) {
      pokerTable.currentBet = seat.roundBet;
      for (let i = 0; i < POKER_SEATS; i++) {
        if (pokerTable.seats[i] && i !== seatIdx) pokerTable.seats[i].acted = false;
      }
    }
    seat.acted = true;
    syncPlayerChips(p);
    pokerTable.announcement = `${seat.name}님 레이즈! (현재 판돈 기준 ${pokerTable.currentBet.toLocaleString()}칩)`;
  } else if (action === 'allin') {
    if (p.chips <= 0) return { ok: false, msg: '올인할 칩이 없습니다.' };
    const allInAmt = p.chips;
    p.chips = 0;
    seat.roundBet += allInAmt;
    seat.totalBet += allInAmt;
    pokerTable.pot += allInAmt;
    if (seat.roundBet > pokerTable.currentBet) {
      pokerTable.currentBet = seat.roundBet;
      for (let i = 0; i < POKER_SEATS; i++) {
        if (pokerTable.seats[i] && i !== seatIdx) pokerTable.seats[i].acted = false;
      }
    }
    seat.acted = true;
    syncPlayerChips(p);
    pokerTable.announcement = `${seat.name}님 올인! (${allInAmt.toLocaleString()}칩)`;
  } else {
    return { ok: false, msg: '알 수 없는 액션입니다.' };
  }

  broadcastRanking();

  if (getActiveInHandSeats().length <= 1) {
    finishShowdown();
    return { ok: true };
  }

  const nextActor = nextActingSeat(seatIdx);
  if (nextActor !== -1) {
    pokerTable.turnSeat = nextActor;
    pokerTable.turnTimer = TURN_SECONDS;
    pokerTable.announcement += ` · ${pokerTable.seats[nextActor]?.name}님 차례`;
    broadcastPokerState();
  } else {
    advancePokerStreetOrShowdown();
  }
  return { ok: true };
}

function buildPokerPayloadFor(viewerId) {
  const revealAllHands = pokerTable.phase === 'showdown';
  const seatsView = pokerTable.seats.map((s, idx) => {
    if (!s) return null;
    const p = players.get(s.playerId);
    const isMe = s.playerId === viewerId;
    const showCards = isMe || (revealAllHands && s.inHand && !s.folded);

    let handEval = null;
    if ((isMe || revealAllHands) && s.inHand && !s.folded && s.hand.length > 0) {
      handEval = evaluateBestPokerHand(s.hand, pokerTable.community).label;
    }

    return {
      seatIdx: idx,
      playerId: s.playerId,
      name: s.name,
      chips: p ? p.chips : 0,
      inHand: s.inHand,
      folded: s.folded,
      roundBet: s.roundBet,
      isDealer: pokerTable.dealerSeat === idx,
      isTurn: pokerTable.turnSeat === idx && ['preflop', 'flop', 'turn', 'river'].includes(pokerTable.phase),
      cards: showCards ? s.hand : (s.inHand && !s.folded ? [null, null] : []),
      handEval,
      isMe
    };
  });

  const mySeatIdx = findPlayerSeatIndex(viewerId);
  const mySeat = mySeatIdx !== -1 ? pokerTable.seats[mySeatIdx] : null;
  const myPlayer = players.get(viewerId);
  const isMyTurn =
    mySeatIdx !== -1 &&
    mySeatIdx === pokerTable.turnSeat &&
    ['preflop', 'flop', 'turn', 'river'].includes(pokerTable.phase) &&
    mySeat?.inHand &&
    !mySeat?.folded;

  return {
    t: 'poker_state',
    phase: pokerTable.phase,
    handNo: pokerTable.handNo,
    turnTimer: pokerTable.turnTimer,
    pot: pokerTable.pot,
    currentBet: pokerTable.currentBet,
    community: pokerTable.community,
    seats: seatsView,
    mySeatIdx,
    isMyTurn,
    toCall: mySeat ? Math.max(0, pokerTable.currentBet - mySeat.roundBet) : 0,
    myChips: myPlayer ? myPlayer.chips : 0,
    announcement: pokerTable.announcement,
    lastWinners: pokerTable.lastWinners
  };
}

function broadcastPokerState() {
  for (const ws of clients) {
    if (ws.readyState !== 1 || !ws.playerId) continue;
    send(ws, buildPokerPayloadFor(ws.playerId));
  }
}

/* ==================== 1:1 내기 오목 ==================== */
const GOMOKU_SIZE = 15;
const GOMOKU_TURN_SEC = 30;
const gomokuRooms = new Map();
const playerGomokuRoom = new Map();

function createEmptyBoard() {
  return Array.from({ length: GOMOKU_SIZE }, () => Array(GOMOKU_SIZE).fill(0));
}

function createGomokuRoomId() {
  return 'GM-' + crypto.randomBytes(2).toString('hex').toUpperCase();
}

function getGomokuRoomList() {
  const list = [];
  for (const room of gomokuRooms.values()) {
    list.push({
      roomId: room.roomId,
      title: room.title,
      wager: room.wager,
      status: room.status,
      hostName: room.hostName,
      guestName: room.guestName || null,
      playerCount: (room.hostId ? 1 : 0) + (room.guestId ? 1 : 0)
    });
  }
  return list;
}

function buildGomokuPayloadFor(playerId) {
  const roomId = playerGomokuRoom.get(playerId);
  const room = roomId ? gomokuRooms.get(roomId) : null;
  if (!room) {
    return { t: 'gomoku_state', room: null, rooms: getGomokuRoomList() };
  }
  return {
    t: 'gomoku_state',
    rooms: getGomokuRoomList(),
    room: {
      roomId: room.roomId,
      title: room.title,
      wager: room.wager,
      status: room.status,
      board: room.board,
      turnColor: room.turnColor,
      turnTimer: room.turnTimer,
      lastMove: room.lastMove,
      winLine: room.winLine,
      winnerColor: room.winnerColor,
      winnerName: room.winnerName,
      endReason: room.endReason,
      black: room.blackId ? { id: room.blackId, name: players.get(room.blackId)?.name || '흑' } : null,
      white: room.whiteId ? { id: room.whiteId, name: players.get(room.whiteId)?.name || '백' } : null,
      myColor: room.blackId === playerId ? 1 : room.whiteId === playerId ? 2 : 0,
      hostId: room.hostId,
      guestId: room.guestId,
      hostName: room.hostName,
      guestName: room.guestName || null
    }
  };
}

function broadcastGomokuToRoom(room) {
  for (const pid of [room.hostId, room.guestId].filter(Boolean)) {
    const p = players.get(pid);
    if (p && p.ws && p.ws.readyState === 1) {
      send(p.ws, buildGomokuPayloadFor(pid));
    }
  }
}

function broadcastGomokuLobby() {
  const list = getGomokuRoomList();
  for (const ws of clients) {
    if (ws.readyState !== 1 || !ws.playerId) continue;
    if (!playerGomokuRoom.get(ws.playerId)) {
      send(ws, { t: 'gomoku_state', room: null, rooms: list });
    }
  }
}

function checkFiveInRow(board, r, c, color) {
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
  for (const [dr, dc] of dirs) {
    const line = [[r, c]];
    let nr = r + dr, nc = c + dc;
    while (nr >= 0 && nr < GOMOKU_SIZE && nc >= 0 && nc < GOMOKU_SIZE && board[nr][nc] === color) {
      line.push([nr, nc]); nr += dr; nc += dc;
    }
    nr = r - dr; nc = c - dc;
    while (nr >= 0 && nr < GOMOKU_SIZE && nc >= 0 && nc < GOMOKU_SIZE && board[nr][nc] === color) {
      line.unshift([nr, nc]); nr -= dr; nc -= dc;
    }
    if (line.length >= 5) return line;
  }
  return null;
}

function isBoardFull(board) {
  for (let r = 0; r < GOMOKU_SIZE; r++) {
    for (let c = 0; c < GOMOKU_SIZE; c++) {
      if (board[r][c] === 0) return false;
    }
  }
  return true;
}

function startGomokuMatch(room) {
  const host = players.get(room.hostId);
  const guest = players.get(room.guestId);
  if (!host || !guest) return;

  host.chips -= room.wager;
  guest.chips -= room.wager;
  syncPlayerChips(host);
  syncPlayerChips(guest);
  broadcastRanking();

  const hostIsBlack = Math.random() < 0.5;
  room.blackId = hostIsBlack ? host.id : guest.id;
  room.whiteId = hostIsBlack ? guest.id : host.id;
  room.board = createEmptyBoard();
  room.turnColor = 1;
  room.turnTimer = GOMOKU_TURN_SEC;
  room.status = 'playing';
  room.lastMove = null;
  room.winLine = null;
  room.winnerColor = 0;
  room.winnerName = '';
  room.endReason = '';

  broadcastGomokuToRoom(room);
  broadcastGomokuLobby();
}

function finishGomokuMatch(room, winnerColor, reasonText) {
  if (room.status !== 'playing') return;
  room.status = 'ended';
  room.turnTimer = 0;
  room.winnerColor = winnerColor;
  room.endReason = reasonText;

  const totalPot = room.wager * 2;
  const blackPlayer = room.blackId ? players.get(room.blackId) : null;
  const whitePlayer = room.whiteId ? players.get(room.whiteId) : null;

  if (winnerColor === 1 && blackPlayer) {
    blackPlayer.chips += totalPot;
    room.winnerName = `${blackPlayer.name} (흑)`;
    syncPlayerChips(blackPlayer);
  } else if (winnerColor === 2 && whitePlayer) {
    whitePlayer.chips += totalPot;
    room.winnerName = `${whitePlayer.name} (백)`;
    syncPlayerChips(whitePlayer);
  } else {
    if (blackPlayer) {
      blackPlayer.chips += room.wager;
      syncPlayerChips(blackPlayer);
    }
    if (whitePlayer) {
      whitePlayer.chips += room.wager;
      syncPlayerChips(whitePlayer);
    }
    room.winnerName = '무승부';
  }

  broadcastRanking();
  broadcastGomokuToRoom(room);
  broadcastGomokuLobby();
}

function removePlayerFromGomoku(playerId) {
  const roomId = playerGomokuRoom.get(playerId);
  if (!roomId) return;
  const room = gomokuRooms.get(roomId);
  playerGomokuRoom.delete(playerId);
  if (!room) return;

  if (room.status === 'playing') {
    const isBlack = room.blackId === playerId;
    const isWhite = room.whiteId === playerId;
    if (isBlack || isWhite) {
      finishGomokuMatch(room, isBlack ? 2 : 1, '상대방 퇴장으로 부전승');
    }
  }

  if (room.hostId === playerId) {
    room.hostId = room.guestId || null;
    room.hostName = room.guestName || '';
    room.guestId = null;
    room.guestName = '';
  } else if (room.guestId === playerId) {
    room.guestId = null;
    room.guestName = '';
  }

  if (!room.hostId && !room.guestId) {
    gomokuRooms.delete(roomId);
  } else if (room.status !== 'playing') {
    room.status = 'waiting';
    room.blackId = null;
    room.whiteId = null;
    broadcastGomokuToRoom(room);
  }
  broadcastGomokuLobby();
}

/* ==================== 메인 라운드 루프 (1초) ==================== */
setInterval(() => {
  // 1) 바카라 루프
  if (baccarat.phase === 'bet') {
    baccarat.timer--;
    if (baccarat.timer <= 0) {
      baccarat.phase = 'reveal';
      baccarat.timer = 7;
      prepareBaccaratRound();
      broadcast({
        t: 'baccarat_reveal',
        timer: baccarat.timer,
        player: baccarat.lastRound.player,
        banker: baccarat.lastRound.banker,
        winner: baccarat.lastRound.winner,
        history: baccarat.history,
        bets: []
      });
    } else {
      broadcast({
        t: 'baccarat',
        phase: 'bet',
        timer: baccarat.timer,
        history: baccarat.history,
        bets: getBaccaratPublicBets()
      });
    }
  } else {
    baccarat.timer--;
    if (baccarat.timer === 2) {
      settleBaccaratRound();
      broadcast({
        t: 'baccarat_settled',
        timer: baccarat.timer,
        winner: baccarat.lastRound?.winner,
        history: baccarat.history,
        bets: []
      });
    } else if (baccarat.timer <= 0) {
      baccarat.phase = 'bet';
      baccarat.timer = 15;
      baccarat.bets.clear();
      broadcast({ t: 'baccarat', phase: 'bet', timer: baccarat.timer, history: baccarat.history, bets: [] });
      broadcastBaccaratBets();
    } else {
      broadcast({ t: 'baccarat', phase: 'reveal', timer: baccarat.timer, history: baccarat.history, bets: [] });
    }
  }

  // 2) 딜러 가위바위보 루프
  if (rpsGame.phase === 'bet') {
    rpsGame.timer--;
    if (rpsGame.timer <= 0) {
      rpsGame.phase = 'result';
      rpsGame.timer = 4;
      settleRpsRound();
    }
    broadcast({ t: 'rps_state', ...getRpsPublicState() });
  } else {
    rpsGame.timer--;
    if (rpsGame.timer <= 0) {
      rpsGame.phase = 'bet';
      rpsGame.timer = 12;
      rpsGame.roundNo += 1;
      rpsGame.dealerHand = null;
      rpsGame.entries.clear();
    }
    broadcast({ t: 'rps_state', ...getRpsPublicState() });
  }

  // 3) 공용 실시간 경마 루프
  if (horseRace.phase === 'bet') {
    horseRace.timer--;
    if (horseRace.timer <= 0) {
      horseRace.phase = 'running';
      horseRace.timer = 8;
      horseRace.positions = [0, 0, 0, 0, 0, 0];
      horseRace.winner = pickWeightedHorse();
      stepHorsePositions(false);
    }
    broadcast({ t: 'horse_state', ...getHorsePublicState() });
  } else if (horseRace.phase === 'running') {
    horseRace.timer--;
    const isFinal = horseRace.timer <= 0;
    stepHorsePositions(isFinal);
    if (isFinal) {
      settleHorseRace();
      horseRace.phase = 'result';
      horseRace.timer = 5;
    }
    broadcast({ t: 'horse_state', ...getHorsePublicState() });
  } else {
    horseRace.timer--;
    if (horseRace.timer <= 0) {
      horseRace.phase = 'bet';
      horseRace.timer = 15;
      horseRace.roundNo += 1;
      horseRace.positions = [0, 0, 0, 0, 0, 0];
      horseRace.winner = null;
    }
    broadcast({ t: 'horse_state', ...getHorsePublicState() });
  }

  // 4) 크래시 대기/폭발 타이머 (running은 아래 250ms 루프에서 처리)
  if (crashGame.phase === 'bet') {
    crashGame.timer--;
    if (crashGame.timer <= 0) {
      crashGame.phase = 'running';
      crashGame.mult = 0.8;
      crashGame.crashAt = pickCrashPoint();
    }
    broadcast({ t: 'crash_state', ...getCrashPublicState() });
  } else if (crashGame.phase === 'crashed') {
    crashGame.timer--;
    if (crashGame.timer <= 0) {
      crashGame.phase = 'bet';
      crashGame.timer = 8;
      crashGame.roundNo += 1;
      crashGame.mult = 0.8;
      crashGame.bets.clear();
    }
    broadcast({ t: 'crash_state', ...getCrashPublicState() });
  }

  // 5) 포커 턴 타이머
  if (['preflop', 'flop', 'turn', 'river'].includes(pokerTable.phase) && pokerTable.turnSeat !== -1) {
    pokerTable.turnTimer--;
    if (pokerTable.turnTimer <= 0) {
      handlePokerTurnAction(pokerTable.seats[pokerTable.turnSeat]?.playerId, 'fold');
    } else {
      broadcastPokerState();
    }
  } else if (pokerTable.phase === 'showdown') {
    pokerTable.turnTimer--;
    if (pokerTable.turnTimer <= 0) startPokerHand();
    else broadcastPokerState();
  }

  // 6) 1:1 내기 오목 턴 타이머
  for (const room of gomokuRooms.values()) {
    if (room.status === 'playing') {
      room.turnTimer--;
      if (room.turnTimer <= 0) {
        const winColor = room.turnColor === 1 ? 2 : 1;
        finishGomokuMatch(room, winColor, '시간 초과 승리');
      } else {
        broadcastGomokuToRoom(room);
      }
    }
  }
}, 1000);

/* ==================== 크래시 고속 상승 루프 (0.25초) ==================== */
setInterval(() => {
  if (crashGame.phase !== 'running') return;

  crashGame.mult = Number((crashGame.mult + 0.1).toFixed(1));
  if (crashGame.mult >= crashGame.crashAt || crashGame.mult >= 10.0) {
    crashGame.mult = Math.min(crashGame.crashAt, 10.0);
    triggerCrashEnd();
  } else {
    broadcast({ t: 'crash_state', ...getCrashPublicState() });
  }
}, 250);

/* ==================== HTTP & WebSocket 서버 ==================== */
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  let filePath = path.join(PUBLIC_DIR, urlPath === '/' ? 'index.html' : urlPath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
});

const wss = new WebSocketServer({ server });

wss.on('connection', ws => {
  clients.add(ws);
  let player = null;

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }

    if (m.t === 'join') {
      const name = String(m.name || 'Player').trim().slice(0, 16) || 'Player';
      const id = crypto.randomBytes(6).toString('hex');
      const initialChips = Object.prototype.hasOwnProperty.call(savedChipsMap, name)
        ? Math.max(0, Math.floor(Number(savedChipsMap[name]) || 0))
        : 1000;
      player = { id, name, chips: initialChips, joined: true, ws, lastBonusAt: 0 };
      saveChipsForName(player.name, player.chips);
      players.set(id, player);
      ws.playerId = id;

      send(ws, {
        t: 'welcome',
        id,
        name: player.name,
        chips: player.chips,
        bonus: getBonusInfo(player),
        baccarat: {
          phase: baccarat.phase,
          timer: baccarat.timer,
          history: baccarat.history,
          bets: getBaccaratPublicBets()
        },
        rps: getRpsPublicState(),
        gomoku: buildGomokuPayloadFor(id),
        horse: getHorsePublicState(),
        crash: getCrashPublicState(),
        poker: buildPokerPayloadFor(id)
      });
      broadcastRanking();
      return;
    }

    if (!player) return;

    if (m.t === 'claim_bonus') {
      const info = getBonusInfo(player);
      if (!info.canClaim) {
        send(ws, { t: 'bonus_status', claimed: false, remainSec: info.remainSec, msg: `보너스까지 ${info.remainSec}초 남았습니다.` });
        return;
      }
      player.lastBonusAt = Date.now();
      player.chips += BONUS_AMOUNT;
      syncPlayerChips(player);
      send(ws, { t: 'bonus_status', claimed: true, amount: BONUS_AMOUNT, remainSec: Math.ceil(BONUS_COOLDOWN_MS / 1000) });
      broadcastRanking();
      return;
    }

    if (m.t === 'chat') {
      const msg = String(m.msg || '').trim().slice(0, 140);
      if (!msg) return;
      broadcast({ t: 'chat', name: player.name, msg, time: Date.now() });
      return;
    }

    if (m.t === 'slots') {
      const amt = Math.floor(Number(m.amount) || 0);
      if (amt <= 0 || player.chips < amt) {
        send(ws, { t: 'err', msg: '베팅액이 올바르지 않거나 칩이 부족합니다.' });
        return;
      }
      player.chips -= amt;
      const syms = ['🍒', '🍋', '🔔', '💎', '7️⃣'];
      const reels = [0, 1, 2].map(() => syms[Math.floor(Math.random() * syms.length)]);
      let mult = 0;
      if (reels[0] === reels[1] && reels[1] === reels[2]) {
        mult = reels[0] === '7️⃣' ? 10 : reels[0] === '💎' ? 7 : 4;
      } else if (reels[0] === reels[1] || reels[1] === reels[2] || reels[0] === reels[2]) {
        mult = 1.5;
      }
      const ret = Math.floor(amt * mult);
      player.chips += ret;
      syncPlayerChips(player);
      send(ws, { t: 'slots', reels, mult, ret, bet: { amount: amt }, chips: player.chips });
      broadcastRanking();
      return;
    }

    if (m.t === 'baccarat_bet') {
      if (baccarat.phase !== 'bet') {
        send(ws, { t: 'err', msg: '지금은 바카라 베팅 시간이 아닙니다.' });
        return;
      }
      const btype = m.btype;
      const amt = Math.floor(Number(m.amount) || 0);
      if (!['player', 'tie', 'banker'].includes(btype) || amt <= 0 || player.chips < amt) {
        send(ws, { t: 'err', msg: '베팅액이 올바르지 않거나 칩이 부족합니다.' });
        return;
      }
      const cur = baccarat.bets.get(player.id) || { player: 0, tie: 0, banker: 0 };
      if ((btype === 'player' && cur.banker > 0) || (btype === 'banker' && cur.player > 0)) {
        send(ws, { t: 'err', msg: '플레이어와 뱅커 동시 베팅은 불가합니다.' });
        return;
      }
      player.chips -= amt;
      cur[btype] = (cur[btype] || 0) + amt;
      baccarat.bets.set(player.id, cur);
      syncPlayerChips(player);
      send(ws, { t: 'baccarat_bet_ack', btype, amount: amt, bets: getBaccaratPublicBets() });
      broadcastBaccaratBets();
      broadcastRanking();
      return;
    }

    if (m.t === 'baccarat_cancel_bet') {
      if (baccarat.phase !== 'bet') {
        send(ws, { t: 'err', msg: '베팅 시간에만 취소할 수 있습니다.' });
        return;
      }
      const cur = baccarat.bets.get(player.id);
      if (!cur) return;
      const refund = (cur.player || 0) + (cur.tie || 0) + (cur.banker || 0);
      if (refund <= 0) return;
      baccarat.bets.delete(player.id);
      player.chips += refund;
      syncPlayerChips(player);
      send(ws, { t: 'baccarat_bet_cleared', refund, bets: getBaccaratPublicBets() });
      broadcastBaccaratBets();
      broadcastRanking();
      return;
    }

    if (m.t === 'rps_play') {
      if (rpsGame.phase !== 'bet') {
        send(ws, { t: 'err', msg: '지금은 가위바위보 선택 시간이 아닙니다.' });
        return;
      }
      const choice = m.choice;
      const amt = Math.floor(Number(m.amount) || 0);
      if (!RPS_CHOICES.includes(choice) || amt <= 0) {
        send(ws, { t: 'err', msg: '선택 또는 베팅액이 올바르지 않습니다.' });
        return;
      }
      const prev = rpsGame.entries.get(player.id);
      const prevAmt = prev ? prev.amount : 0;
      if (player.chips + prevAmt < amt) {
        send(ws, { t: 'err', msg: '보유 칩이 부족합니다.' });
        return;
      }
      player.chips = player.chips + prevAmt - amt;
      rpsGame.entries.set(player.id, { name: player.name, choice, amount: amt, outcome: null, ret: 0 });
      syncPlayerChips(player);
      send(ws, { t: 'rps_bet_ack', choice, amount: amt });
      broadcast({ t: 'rps_state', ...getRpsPublicState() });
      broadcastRanking();
      return;
    }

    if (m.t === 'rps_cancel') {
      if (rpsGame.phase !== 'bet') return;
      const prev = rpsGame.entries.get(player.id);
      if (!prev) return;
      rpsGame.entries.delete(player.id);
      player.chips += prev.amount;
      syncPlayerChips(player);
      send(ws, { t: 'rps_bet_cleared', refund: prev.amount });
      broadcast({ t: 'rps_state', ...getRpsPublicState() });
      broadcastRanking();
      return;
    }

    if (m.t === 'horse_bet') {
      if (horseRace.phase !== 'bet') {
        send(ws, { t: 'err', msg: '지금은 경주 베팅 시간이 아닙니다.' });
        return;
      }
      const horseNo = Number(m.horseNo);
      const amt = Math.floor(Number(m.amount) || 0);
      if (!HORSES.some(h => h.no === horseNo) || amt <= 0 || player.chips < amt) {
        send(ws, { t: 'err', msg: '베팅액이 올바르지 않거나 칩이 부족합니다.' });
        return;
      }
      const cur = horseRace.bets.get(player.id);
      if (cur && cur.horseNo !== horseNo) {
        send(ws, { t: 'err', msg: '한 경주에는 한 마리에만 베팅할 수 있습니다.' });
        return;
      }
      player.chips -= amt;
      const nextAmt = (cur ? cur.amount : 0) + amt;
      horseRace.bets.set(player.id, { name: player.name, horseNo, amount: nextAmt });
      syncPlayerChips(player);
      send(ws, { t: 'horse_bet_ack', horseNo, amount: nextAmt });
      broadcast({ t: 'horse_state', ...getHorsePublicState() });
      broadcastRanking();
      return;
    }

    if (m.t === 'crash_bet') {
      if (crashGame.phase !== 'bet') {
        send(ws, { t: 'err', msg: '베팅 대기 시간에만 탑승할 수 있습니다.' });
        return;
      }
      const amt = Math.floor(Number(m.amount) || 0);
      if (amt <= 0 || player.chips < amt) {
        send(ws, { t: 'err', msg: '베팅액이 올바르지 않거나 칩이 부족합니다.' });
        return;
      }
      const cur = crashGame.bets.get(player.id);
      player.chips -= amt;
      const nextAmt = (cur ? cur.amount : 0) + amt;
      crashGame.bets.set(player.id, { name: player.name, amount: nextAmt, cashedOutAt: null, payout: 0 });
      syncPlayerChips(player);
      send(ws, { t: 'crash_bet_ack', amount: nextAmt });
      broadcast({ t: 'crash_state', ...getCrashPublicState() });
      broadcastRanking();
      return;
    }

    if (m.t === 'crash_cashout') {
      if (crashGame.phase !== 'running') return;
      const b = crashGame.bets.get(player.id);
      if (!b || b.cashedOutAt !== null) return;
      const payout = Math.floor(b.amount * crashGame.mult);
      b.cashedOutAt = crashGame.mult;
      b.payout = payout;
      player.chips += payout;
      syncPlayerChips(player);
      send(ws, { t: 'crash_cashout_ack', mult: crashGame.mult, payout, chips: player.chips });
      broadcast({ t: 'crash_state', ...getCrashPublicState() });
      broadcastRanking();
      return;
    }

    if (m.t === 'poker_sit') {
      const seatIdx = Number(m.seatIdx);
      if (!Number.isInteger(seatIdx) || seatIdx < 0 || seatIdx >= POKER_SEATS) return;
      if (findPlayerSeatIndex(player.id) !== -1) {
        send(ws, { t: 'err', msg: '이미 좌석에 앉아 있습니다.' });
        return;
      }
      if (pokerTable.seats[seatIdx]) {
        send(ws, { t: 'err', msg: '이미 다른 플레이어가 앉은 자리입니다.' });
        return;
      }
      pokerTable.seats[seatIdx] = {
        playerId: player.id,
        name: player.name,
        hand: [],
        inHand: false,
        folded: false,
        roundBet: 0,
        totalBet: 0,
        acted: false,
        evalLabel: null
      };
      if (pokerTable.phase === 'waiting' && getSeatedCount() >= 2) startPokerHand();
      else broadcastPokerState();
      return;
    }

    if (m.t === 'poker_stand') {
      const seatIdx = findPlayerSeatIndex(player.id);
      if (seatIdx === -1) return;
      const wasTurn = pokerTable.turnSeat === seatIdx;
      const seat = pokerTable.seats[seatIdx];
      if (seat && seat.inHand && !seat.folded) seat.folded = true;
      pokerTable.seats[seatIdx] = null;

      if (getSeatedCount() < 2 && pokerTable.phase !== 'waiting') {
        pokerTable.phase = 'waiting';
        pokerTable.turnSeat = -1;
        pokerTable.turnTimer = 0;
        pokerTable.community = [];
        pokerTable.pot = 0;
        pokerTable.currentBet = 0;
        pokerTable.announcement = '인원이 부족하여 대기 중입니다.';
        broadcastPokerState();
        return;
      }

      if (wasTurn && ['preflop', 'flop', 'turn', 'river'].includes(pokerTable.phase)) {
        const remain = getActiveInHandSeats();
        if (remain.length <= 1) finishShowdown();
        else {
          const nextActor = nextActingSeat(seatIdx);
          if (nextActor !== -1) {
            pokerTable.turnSeat = nextActor;
            pokerTable.turnTimer = TURN_SECONDS;
            broadcastPokerState();
          } else {
            advancePokerStreetOrShowdown();
          }
        }
      } else {
        broadcastPokerState();
      }
      return;
    }

    if (m.t === 'poker_action') {
      const res = handlePokerTurnAction(player.id, m.action, m.raiseAdd);
      if (!res.ok) send(ws, { t: 'err', msg: res.msg });
      return;
    }

    if (m.t === 'gomoku_get') {
      send(ws, buildGomokuPayloadFor(player.id));
      return;
    }

    if (m.t === 'gomoku_create') {
      if (playerGomokuRoom.has(player.id)) {
        send(ws, { t: 'err', msg: '이미 오목 방에 참여 중입니다.' });
        return;
      }
      const wager = Math.floor(Number(m.wager) || 0);
      if (wager <= 0 || player.chips < wager) {
        send(ws, { t: 'err', msg: '판돈이 올바르지 않거나 보유 칩이 부족합니다.' });
        return;
      }
      const roomId = createGomokuRoomId();
      const title = String(m.title || `${player.name}님의 내기 오목`).trim().slice(0, 24) || `${player.name}님의 내기 오목`;
      const room = {
        roomId,
        title,
        wager,
        status: 'waiting',
        hostId: player.id,
        hostName: player.name,
        guestId: null,
        guestName: '',
        blackId: null,
        whiteId: null,
        board: createEmptyBoard(),
        turnColor: 1,
        turnTimer: GOMOKU_TURN_SEC,
        lastMove: null,
        winLine: null,
        winnerColor: 0,
        winnerName: '',
        endReason: ''
      };
      gomokuRooms.set(roomId, room);
      playerGomokuRoom.set(player.id, roomId);
      send(ws, buildGomokuPayloadFor(player.id));
      broadcastGomokuLobby();
      return;
    }

    if (m.t === 'gomoku_join') {
      if (playerGomokuRoom.has(player.id)) {
        send(ws, { t: 'err', msg: '이미 오목 방에 참여 중입니다.' });
        return;
      }
      const room = gomokuRooms.get(String(m.roomId || ''));
      if (!room || room.status !== 'waiting' || room.guestId) {
        send(ws, { t: 'err', msg: '입장할 수 없는 방입니다.' });
        return;
      }
      if (player.chips < room.wager) {
        send(ws, { t: 'err', msg: `판돈(${room.wager.toLocaleString()}칩)이 부족합니다.` });
        return;
      }
      room.guestId = player.id;
      room.guestName = player.name;
      playerGomokuRoom.set(player.id, room.roomId);
      startGomokuMatch(room);
      return;
    }

    if (m.t === 'gomoku_move') {
      const roomId = playerGomokuRoom.get(player.id);
      const room = roomId ? gomokuRooms.get(roomId) : null;
      if (!room || room.status !== 'playing') {
        send(ws, { t: 'err', msg: '진행 중인 오목 판이 아닙니다.' });
        return;
      }
      const myColor = room.blackId === player.id ? 1 : room.whiteId === player.id ? 2 : 0;
      if (myColor === 0 || myColor !== room.turnColor) {
        send(ws, { t: 'err', msg: '내 차례가 아닙니다.' });
        return;
      }
      const r = Number(m.r);
      const c = Number(m.c);
      if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= GOMOKU_SIZE || c < 0 || c >= GOMOKU_SIZE) {
        send(ws, { t: 'err', msg: '잘못된 착수 위치입니다.' });
        return;
      }
      if (room.board[r][c] !== 0) {
        send(ws, { t: 'err', msg: '이미 돌이 놓인 자리입니다.' });
        return;
      }

      room.board[r][c] = myColor;
      room.lastMove = { r, c, color: myColor };

      const line = checkFiveInRow(room.board, r, c, myColor);
      if (line) {
        room.winLine = line;
        finishGomokuMatch(room, myColor, '5목 완성 승리!');
        return;
      }
      if (isBoardFull(room.board)) {
        finishGomokuMatch(room, 0, '착수 가능 칸 소진 (무승부)');
        return;
      }

      room.turnColor = myColor === 1 ? 2 : 1;
      room.turnTimer = GOMOKU_TURN_SEC;
      broadcastGomokuToRoom(room);
      return;
    }

    if (m.t === 'gomoku_rematch') {
      const roomId = playerGomokuRoom.get(player.id);
      const room = roomId ? gomokuRooms.get(roomId) : null;
      if (!room || room.status !== 'ended') return;
      const host = players.get(room.hostId);
      const guest = players.get(room.guestId);
      if (!host || !guest) {
        send(ws, { t: 'err', msg: '상대방이 방에 없습니다.' });
        return;
      }
      if (host.chips < room.wager || guest.chips < room.wager) {
        send(ws, { t: 'err', msg: '두 플레이어 모두 판돈 칩이 있어야 재대결할 수 있습니다.' });
        return;
      }
      startGomokuMatch(room);
      return;
    }

    if (m.t === 'gomoku_surrender') {
      const roomId = playerGomokuRoom.get(player.id);
      const room = roomId ? gomokuRooms.get(roomId) : null;
      if (!room || room.status !== 'playing') return;
      const winColor = room.blackId === player.id ? 2 : room.whiteId === player.id ? 1 : 0;
      if (winColor > 0) finishGomokuMatch(room, winColor, '상대 기권 승리');
      return;
    }

    if (m.t === 'gomoku_leave') {
      removePlayerFromGomoku(player.id);
      send(ws, { t: 'gomoku_state', room: null, rooms: getGomokuRoomList() });
      return;
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    if (player) {
      saveChipsForName(player.name, player.chips);
      removePlayerFromGomoku(player.id);
      const seatIdx = findPlayerSeatIndex(player.id);
      if (seatIdx !== -1) {
        pokerTable.seats[seatIdx] = null;
        if (getSeatedCount() < 2) {
          pokerTable.phase = 'waiting';
          pokerTable.turnSeat = -1;
          pokerTable.announcement = '인원이 부족하여 대기 중입니다.';
        }
        broadcastPokerState();
      }
      players.delete(player.id);
      broadcastRanking();
    }
  });
});

server.listen(PORT, () => {
  console.log(`DH's Royal server running on http://localhost:${PORT}`);
});