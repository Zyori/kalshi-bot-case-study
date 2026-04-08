import { loadConfig } from './config.js';
import { KalshiRestClient } from './api/kalshi-rest.js';
import { getLogger } from './logging/logger.js';

const config = loadConfig();
const logger = getLogger('error', config.nodeEnv);
const rest = new KalshiRestClient(config, logger);

const pos = await (rest as any).request('GET', '/portfolio/positions?limit=10');
console.log('All positions:', JSON.stringify(pos.value, null, 2));

const balance = await (rest as any).request('GET', '/portfolio/balance');
console.log('\nBalance:', JSON.stringify(balance.value, null, 2));

const fills = await (rest as any).request('GET', '/portfolio/fills?limit=5');
console.log('\nRecent fills:', JSON.stringify(fills.value, null, 2));

// Check the specific market
const market = await (rest as any).request('GET', '/markets/KXNBASPREAD-26MAR14CHASAS-SAS1');
console.log('\nMarket status:', JSON.stringify(market.value, null, 2));
