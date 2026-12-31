import { useState } from 'react';
import TelegramBotPreview from './components/TelegramBotPreview';
import MiniApp from './components/webapp/MiniApp';

export default function App() {
  const [view, setView] = useState<'webapp' | 'simulator'>('webapp');

  if (view === 'simulator') {
    return (
      <div className="relative min-h-screen">
        <TelegramBotPreview />
        <button
          type="button"
          onClick={() => setView('webapp')}
          className="fixed bottom-4 right-4 z-50 h-11 px-4 rounded-2xl btn-crimson text-xs font-semibold text-white shadow-xl cursor-pointer whitespace-nowrap"
        >
          Open Web App
        </button>
      </div>
    );
  }

  return <MiniApp onOpenBotSimulator={() => setView('simulator')} />;
}
