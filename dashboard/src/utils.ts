// Series prefix → [series-slug, title-slug] for Kalshi URLs
const KALSHI_SERIES_SLUGS: Record<string, [string, string]> = {
  'KXNBAGAME': ['kxnbagame', 'professional-basketball-game'],
  'KXNBASPREAD': ['kxnbaspread', 'professional-basketball-spread'],
  'KXNBATOTAL': ['kxnbatotal', 'professional-basketball-total'],
  'KXNCAAMBGAME': ['kxncaambgame', 'college-basketball-game'],
  'KXNCAAMBSPREAD': ['kxncaambspread', 'college-basketball-spread'],
  'KXNCAAMBTOTAL': ['kxncaambtotal', 'college-basketball-total'],
  'KXNHLGAME': ['kxnhlgame', 'professional-hockey-game'],
  'KXNHLSPREAD': ['kxnhlspread', 'professional-hockey-spread'],
  'KXNHLTOTAL': ['kxnhltotal', 'professional-hockey-total'],
  'KXSOCMATCH': ['kxsocmatch', 'soccer-match'],
  'KXSOCSPREAD': ['kxsocspread', 'soccer-spread'],
  'KXSOCTOTAL': ['kxsoctotal', 'soccer-total'],
  'KXSOCCERSPREAD': ['kxsoccerspread', 'soccer-spread'],
  'KXEPLTOTAL': ['kxepltotal', 'premier-league-total'],
  'KXMLSSPREAD': ['kxmlsspread', 'mls-spread'],
  'KXPREMIERLEAGUE': ['kxpremierleague', 'premier-league'],
  'KXUCLGAME': ['kxuclgame', 'ucl-game'],
  'KXUCLTOTAL': ['kxucltotal', 'ucl-total'],
  'KXUCLSPREAD': ['kxuclspread', 'ucl-spread'],
  'KXMLBGAME': ['kxmlbgame', 'mlb-game'],
  'KXMLBSPREAD': ['kxmlbspread', 'mlb-spread'],
  'KXMLBTOTAL': ['kxmlbtotal', 'mlb-total'],
  'KXINTLFRIENDLYGAME': ['kxintlfriendlygame', 'intl-friendlies-game'],
  'KXINTLFRIENDLYSPREAD': ['kxintlfriendlyspread', 'intl-friendlies-spread'],
  'KXINTLFRIENDLYTOTAL': ['kxintlfriendlytotal', 'intl-friendlies-total'],
};

export function kalshiUrl(ticker: string | null): string | null {
  if (!ticker) return null;
  // Extract event ticker: drop the last segment (line/spread number)
  // KXNBATOTAL-26MAR18TORCHI-247 → KXNBATOTAL-26MAR18TORCHI
  const parts = ticker.split('-');
  const eventTicker = parts.length >= 3 ? parts.slice(0, -1).join('-') : ticker;

  // Find series prefix
  const prefix = Object.keys(KALSHI_SERIES_SLUGS).find(p => ticker.startsWith(p));
  if (prefix) {
    const [series, slug] = KALSHI_SERIES_SLUGS[prefix];
    return `https://kalshi.com/markets/${series}/${slug}/${eventTicker.toLowerCase()}`;
  }
  // Fallback: best guess
  return `https://kalshi.com/markets/${eventTicker.toLowerCase()}`;
}

export function shortMarket(market: string | null): string {
  if (!market) return '—';
  // KXNHLTOTAL-26MAR16BOSNJ-3 → BOS v NJ Total O/U 3 (NHL)
  // KXNHLSPREAD-26MAR16LANYR-LA1 → LA v NYR Spread LA1 (NHL)
  // KXNBAGAME-26MAR16DALCLE → DAL v CLE (NBA)
  // KXATPCHALLENGERMATCH-26MAR16VANTOB-VAN → VAN v TOB (ATP)
  const parts = market.split('-');
  const prefix = parts[0];

  // Detect sport
  let sport = '';
  if (prefix.includes('NCAAB') || prefix.includes('NCAAMB')) sport = 'NCAAB';
  else if (prefix.includes('NBA')) sport = 'NBA';
  else if (prefix.includes('NHL')) sport = 'NHL';
  else if (prefix.includes('MLB')) sport = 'MLB';
  else if (prefix.includes('UFC')) sport = 'UFC';
  else if (prefix.includes('ATP') || prefix.includes('CHALLENGER')) sport = 'ATP';
  else if (prefix.includes('WTA')) sport = 'WTA';
  else if (prefix.includes('INTLFRIENDLY')) sport = 'FIFA';
  else if (prefix.includes('SOC') || prefix.includes('MLS') || prefix.includes('EPL')) sport = 'Soccer';
  else if (prefix.includes('PGA') || prefix.includes('GOLF') || prefix.includes('TGL')) sport = 'Golf';
  else if (prefix.includes('WBC')) sport = 'WBC';

  // Detect market type
  let type = '';
  if (prefix.includes('TOTAL')) type = 'Over';
  else if (prefix.includes('SPREAD')) type = 'Spread';
  else if (prefix.includes('GAME') || prefix.includes('MATCH') || prefix.includes('FIGHT')) type = 'ML';
  else if (prefix.includes('RFI')) type = 'RFI';
  else if (prefix.includes('HIT')) type = 'Hits';

  // Extract teams from middle segment: "26MAR16BOSNJ" → "BOS" + "NJ"
  const midPart = parts.length >= 2 ? parts[1] : '';
  const teamsStr = midPart.replace(/^\d{2}[A-Z]{3}\d{2}(\d{4})?/, '');

  // Known team abbreviations (longest first to match greedily)
  const TEAMS = [
    'BOS','NYR','NYI','NYM','NYY','NYJ','NYK','NJD',
    'LAL','LAC','LAD','LAA','LAR','LAG','LAS',
    'DAL','CLE','CHI','CHC','CWS','DET','MIN','MIL',
    'PHI','PHX','PIT','ATL','MIA','ORL','IND','WAS',
    'TOR','MTL','OTT','WPG','CGY','EDM','VAN','SEA',
    'STL','NSH','CAR','CBJ','FLA','TBL','ARI','COL',
    'SAS','HOU','MEM','NOP','DEN','UTA','POR','SAC',
    'GSW','OKC','BKN','CIN','BAL','TEX','KC','TB','SF',
    'SD','BUF','NE','GB','NO','JAX',
    'LA','NJ','NY',
  ];

  // Try to match two team codes from the concatenated string
  let teams = teamsStr;
  if (teamsStr.length >= 4) {
    let matched = false;
    for (const t1 of TEAMS) {
      if (teamsStr.startsWith(t1)) {
        const rest = teamsStr.slice(t1.length);
        if (rest.length >= 2) {
          teams = `${t1} v ${rest}`;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      const mid = Math.ceil(teamsStr.length / 2);
      const t1 = teamsStr.slice(0, mid);
      const t2 = teamsStr.slice(mid);
      if (t2.length >= 2) teams = `${t1} v ${t2}`;
    }
  }

  // Last segment: line number (3), spread side (LA1), outcome (PIT)
  const lastPart = parts.length >= 3 ? parts[parts.length - 1] : '';
  let suffix = '';
  if ((type === 'Spread' || type === 'Over') && lastPart) {
    // Kalshi ticker N → floor_strike N.5 (confirmed via API)
    // e.g. -230 = Over 230.5, -ATL9 = ATL -9.5
    const display = lastPart.replace(/(\d+)$/, (_, n) => n + '.5');
    suffix = ` ${display}`;
  }
  else if (type === 'ML' && lastPart) suffix = ` ${lastPart}`;
  else if (type && lastPart) suffix = ` ${lastPart}`;
  else if (!type && lastPart && parts.length >= 3) suffix = ` ${lastPart}`;

  const label = [teams, type ? type + suffix : suffix].filter(Boolean).join(' ');
  return sport ? `${label} (${sport})` : label || market;
}
