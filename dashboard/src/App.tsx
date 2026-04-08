import { useState } from 'react';
import { LiveView } from './LiveView';
import { SessionsView } from './SessionsView';
import { CalendarView } from './CalendarView';
import { StrategyView } from './StrategyView';
import { ControlsView } from './ControlsView';
import { EspnView } from './EspnView';
import { PublicView } from './PublicView';
import './styles.css';

type Tab = 'live' | 'public' | 'sessions' | 'calendar' | 'strategy' | 'controls' | 'espn';

export function App() {
  const [tab, setTab] = useState<Tab>('live');

  return (
    <div className="app">
      <header>
        <h1>Kalshi Bot</h1>
        <nav>
          <button className={tab === 'live' ? 'active' : ''} onClick={() => setTab('live')}>Operator</button>
          <button className={tab === 'public' ? 'active' : ''} onClick={() => setTab('public')}>Public</button>
          <button className={tab === 'espn' ? 'active' : ''} onClick={() => setTab('espn')}>ESPN</button>
          <button className={tab === 'sessions' ? 'active' : ''} onClick={() => setTab('sessions')}>Sessions</button>
          <button className={tab === 'calendar' ? 'active' : ''} onClick={() => setTab('calendar')}>Calendar</button>
          <button className={tab === 'controls' ? 'active' : ''} onClick={() => setTab('controls')}>Config</button>
          <button className={tab === 'strategy' ? 'active' : ''} onClick={() => setTab('strategy')}>Strategy</button>
        </nav>
      </header>
      <main>
        {tab === 'live' && <LiveView />}
        {tab === 'public' && <PublicView />}
        {tab === 'controls' && <ControlsView />}
        {tab === 'espn' && <EspnView />}
        {tab === 'sessions' && <SessionsView />}
        {tab === 'calendar' && <CalendarView />}
        {tab === 'strategy' && <StrategyView />}
      </main>
    </div>
  );
}
