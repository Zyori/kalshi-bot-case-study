export interface StartupPreflightStatus {
  checkedAt: string | null;
  balanceOk: boolean;
  balanceCents: number | null;
  openOrdersFetchOk: boolean;
  positionsFetchOk: boolean;
  botOpenOrdersAtBoot: number;
  botPositionsAtBoot: number;
  staleOrdersCanceled: number;
  openBotOrdersRemainingAfterCleanup: number | null;
  recoveredPositions: number;
  shutdownStateFound: boolean;
  shutdownSessionsFound: number;
  shutdownTradesRecovered: number;
}

export interface StartupPreflightAssessment {
  mechanicallyReady: boolean;
  cleanStart: boolean;
  issues: string[];
  advisories: string[];
}

export function createStartupPreflightStatus(): StartupPreflightStatus {
  return {
    checkedAt: null,
    balanceOk: false,
    balanceCents: null,
    openOrdersFetchOk: false,
    positionsFetchOk: false,
    botOpenOrdersAtBoot: 0,
    botPositionsAtBoot: 0,
    staleOrdersCanceled: 0,
    openBotOrdersRemainingAfterCleanup: null,
    recoveredPositions: 0,
    shutdownStateFound: false,
    shutdownSessionsFound: 0,
    shutdownTradesRecovered: 0,
  };
}

export function assessStartupPreflight(status: StartupPreflightStatus): StartupPreflightAssessment {
  const issues: string[] = [];
  const advisories: string[] = [];

  if (!status.balanceOk || status.balanceCents == null) {
    issues.push('Balance check failed at startup');
  }
  if (!status.openOrdersFetchOk) {
    issues.push('Open orders could not be fetched at startup');
  }
  if (!status.positionsFetchOk) {
    issues.push('Positions could not be fetched at startup');
  }
  if ((status.openBotOrdersRemainingAfterCleanup ?? 0) > 0) {
    issues.push(`Bot open orders remain after startup cleanup (${status.openBotOrdersRemainingAfterCleanup})`);
  }

  if (status.botOpenOrdersAtBoot > 0) {
    advisories.push(`Startup found ${status.botOpenOrdersAtBoot} bot open orders`);
  }
  if (status.botPositionsAtBoot > 0) {
    advisories.push(`Startup found ${status.botPositionsAtBoot} bot positions`);
  }
  if (status.recoveredPositions > 0) {
    advisories.push(`Startup recovered ${status.recoveredPositions} positions into sessions`);
  }
  if (status.shutdownStateFound) {
    advisories.push(`Startup consumed shutdown state with ${status.shutdownSessionsFound} saved sessions`);
  }
  if (status.shutdownTradesRecovered > 0) {
    advisories.push(`Startup replayed ${status.shutdownTradesRecovered} offline shutdown trades`);
  }

  return {
    mechanicallyReady: issues.length === 0,
    cleanStart: status.botOpenOrdersAtBoot === 0
      && status.botPositionsAtBoot === 0
      && status.recoveredPositions === 0
      && !status.shutdownStateFound,
    issues,
    advisories,
  };
}
