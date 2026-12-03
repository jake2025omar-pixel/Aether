import React, { Suspense, lazy, useState, useCallback, useRef } from 'react';
import aetherCatalog from './data/aetherCatalog.json';

type ChatMessage = {
  id: string;
  sender: 'user' | 'gemini';
  text: string;
  emotion?: CompanionEmotion;
};
import { InteractionBar } from './components/InteractionBar';
import { Navigation, NavDestination } from './components/ui/Navigation';
import { AuthControl } from './components/AuthControl';
import { AdultConsentGate } from './components/AdultConsentGate';
import { Terminal } from 'lucide-react';
import {
  CompanionState,
  CompanionEmotion,
  parseCompanionResponse,
  COMPANION_DISPLAY_NAME,
} from './lib/companionPersonality';
import { companionVoice } from './lib/companionVoice';
import { VisemeFrame } from './lib/phonemeLipSync';

// Keep the initial consent shell small. Heavy 3D and secondary views load only
// when the corresponding view is actually needed.
const CompanionEnvironment = lazy(() => import('./components/CompanionEnvironment').then(({ CompanionEnvironment: component }) => ({ default: component })));
const WardrobeView = lazy(() => import('./components/WardrobeView').then(({ WardrobeView: component }) => ({ default: component })));
const AboutView = lazy(() => import('./components/AboutView').then(({ AboutView: component }) => ({ default: component })));
const SupportView = lazy(() => import('./components/SupportView').then(({ SupportView: component }) => ({ default: component })));
const DeveloperInspectionModal = lazy(() => import('./components/dev/DeveloperInspectionModal').then(({ DeveloperInspectionModal: component }) => ({ default: component })));

const ChunkLoadingFallback = () => (
  <div className="absolute inset-0 flex items-center justify-center bg-[#06030B]/80 text-xs text-white/60 font-mono">
    جاري تحميل مساحة Aether…
  </div>
);

const pathToView = (path: string): NavDestination => {
  const clean = path.replace(/\/$/, '') || '/';
  if (clean === '/wardrobe') return 'wardrobe';
  if (clean === '/about') return 'about';
  if (clean === '/support') return 'support';
  return 'home';
};

const viewToPath = (view: NavDestination): string => {
  return view === 'home' ? '/' : `/${view}`;
};

const ChatTranscript: React.FC<{ messages: ChatMessage[] }> = ({ messages }) => {
  const visibleMessages = messages.slice(-6);
  if (visibleMessages.length === 0) return null;

  return (
    <div
      aria-live="polite"
      aria-label="سجل محادثة رامونا"
      className="pointer-events-auto w-full max-w-xl mx-auto px-3 sm:px-4 mb-2 max-h-[30svh] overflow-y-auto space-y-1.5"
    >
      {visibleMessages.map((message) => (
        <div
          key={message.id}
          className={`rounded-2xl px-3 py-2 text-sm leading-6 backdrop-blur-md border ${
            message.sender === 'user'
              ? 'ml-8 bg-purple-950/55 border-purple-300/15 text-white/85'
              : 'mr-8 bg-slate-950/70 border-cyan-200/15 text-white'
          }`}
        >
          <span className="sr-only">{message.sender === 'user' ? 'أنت' : 'رامونا'}: </span>
          {message.text}
        </div>
      ))}
    </div>
  );
};

export default function App() {
  const [adultConsentGranted, setAdultConsentGranted] = useState(false);
  const [voiceMuted, setVoiceMuted] = useState(() => {
    try {
      return window.localStorage.getItem('aether.voice-muted') === 'true';
    } catch {
      return false;
    }
  });

  const [activeView, setActiveView] = useState<NavDestination>(() => {
    if (typeof window !== 'undefined') {
      return pathToView(window.location.pathname);
    }
    return 'home';
  });

  const navigateTo = useCallback((view: NavDestination) => {
    setActiveView(view);
    if (typeof window !== 'undefined') {
      const targetPath = viewToPath(view);
      if (window.location.pathname !== targetPath) {
        window.history.pushState({ view }, '', targetPath);
      }
    }
  }, []);

  React.useEffect(() => {
    const handlePopState = () => {
      setActiveView(pathToView(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const primaryCharacterUrl = '/assets/characters/dark_ice/dark_ice.vrm';
  const defaultEnvironment = aetherCatalog.assets[
    aetherCatalog.default_environment as keyof typeof aetherCatalog.assets
  ];
  const primaryEnvironmentUrl = defaultEnvironment?.status === 'WEB_READY'
    && typeof defaultEnvironment.runtime_file === 'string'
    ? defaultEnvironment.runtime_file
    : null;

  // Companion 3D State & Expression
  const [companionState, setCompanionState] = useState<CompanionState>('IDLE');
  const [companionEmotion, setCompanionEmotion] = useState<CompanionEmotion>('NEUTRAL');
  const [visemeMouthOpen, setVisemeMouthOpen] = useState<number>(0);
  const [visemeFrame, setVisemeFrame] = useState<VisemeFrame | null>(null);
  const [currentSpeechText, setCurrentSpeechText] = useState<string | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [interimTranscript, setInterimTranscript] = useState<string | null>(null);
  const [isComposerFocused, setIsComposerFocused] = useState(false);

  // Manage chat sessions
  const [currentChatId, setCurrentChatId] = useState<string>('default-session');
  const [chats, setChats] = useState<Record<string, ChatMessage[]>>({
    'default-session': [],
  });
  const [loading, setLoading] = useState(false);
  const [isDevModalOpen, setIsDevModalOpen] = useState(false);
  const recoveryTimerRef = useRef<number | null>(null);

  React.useEffect(() => {
    companionVoice.setMuted(voiceMuted);
    try {
      window.localStorage.setItem('aether.voice-muted', String(voiceMuted));
    } catch {
      // Storage unavailable in private browsing
    }
  }, [voiceMuted]);

  React.useEffect(() => {
    try {
      window.localStorage.removeItem('aether.adult-consent');
    } catch {
      // Consent is kept in memory only for the current page session.
    }
  }, []);

  // Global Developer Mode shortcut: Shift + D
  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.shiftKey && (e.key === 'D' || e.key === 'd')) {
        if (document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
          setIsDevModalOpen((prev) => !prev);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Reference for history payload
  const chatsRef = useRef(chats);
  chatsRef.current = chats;

  /**
   * Handles user input from the 3D room (Voice or Text),
   * querying Gemini and speaking the response aloud with Lip Sync.
   */
  const handleCompanionInteraction = useCallback(async (query: string) => {
    if (!query.trim() || loading || !adultConsentGranted) return;

    // Movement commands are handled by the room controller, not fabricated as
    // AI dialogue. The graph exposes 1,000+ deterministic floor points plus
    // semantic bed/sofa approach points.
    const movementQuery = query.trim().toLowerCase()
      .normalize('NFKC')
      .replace(/[إأآ]/g, 'ا')
      .replace(/\s+/g, ' ');
    let pointId: string | null = null;
    if (/(?:سرير|فراش|نام|نوم|استلق|تمد(?:د|دي|دوا)|bed)/i.test(movementQuery)) pointId = 'bed-primary-approach';
    else if (/(?:كنبة|اريكة|اجلس|جلس|اقعد|قعد|sofa|couch)/i.test(movementQuery)) pointId = 'sofa-main-approach';
    else {
      const pointMatch = movementQuery.match(/(?:نقطة|point)\s*[-_#]?\s*(\d{1,4})/i);
      if (pointMatch) pointId = `floor-${pointMatch[1].padStart(4, '0')}`;
    }
    if (pointId) {
      window.dispatchEvent(new CustomEvent('aether:trigger-nav', { detail: { pointId } }));
      setVoiceError('تم إرسال أمر الحركة إلى الغرفة.');
      window.setTimeout(() => setVoiceError(null), 2500);
      return;
    }

    if (recoveryTimerRef.current !== null) {
      window.clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }

    // Interrupt any ongoing speech & unlock AudioContext
    companionVoice.stopSpeaking();
    companionVoice.unlockAudio();
    setCurrentSpeechText(null);
    setVoiceError(null);
    setCompanionState('THINKING');
    setLoading(true);

    const userMessageId = 'u-' + Date.now();
    const companionMessageId = 'c-' + Date.now();
    const currentMessages = chatsRef.current[currentChatId] || [];

    // Save into history in background
    setChats((prev) => ({
      ...prev,
      [currentChatId]: [
        ...(prev[currentChatId] || []),
        { id: userMessageId, sender: 'user', text: query },
      ],
    }));

    try {
      const historyPayload = currentMessages.slice(-6).map((m) => ({
        role: m.sender === 'user' ? 'user' : 'model',
        // Preserve the companion's last expressed emotion as model context,
        // while keeping the visible transcript and spoken text tag-free.
        text: m.sender === 'gemini' && m.emotion
          ? `[EMOTION: ${m.emotion}] ${m.text}`
          : m.text,
      }));

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 55000);

      let res: Response;
      try {
        res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            message: query.slice(0, 20000),
            history: historyPayload,
            stream: false,
            adultContentConsent: adultConsentGranted,
          }),
        });
      } finally {
        clearTimeout(timeoutId);
      }

      if (!res.ok) {
        const errData = await res.json().catch(() => null) as { error?: string; code?: string } | null;
        const isArabic = /[\u0600-\u06FF]/.test(query);
        const fallbackMsg = res.status === 429
          ? (isArabic ? 'الخدمة مشغولة مؤقتاً. لم يتم توليد رد.' : 'The AI service is busy. No response was generated.')
          : res.status === 403
            ? (isArabic ? 'موافقة البالغين مطلوبة لمتابعة المحادثة.' : 'Adult consent is required to continue.')
            : (isArabic ? 'تعذر توليد رد من Gemini حالياً.' : 'Gemini could not generate a response right now.');
        setVoiceError(errData?.error || fallbackMsg);
        window.setTimeout(() => setVoiceError(null), 4000);
        setCompanionState('TECHNICAL_ERROR');
        setCompanionEmotion('CONFUSED');
        return;
      } else {
        const data = await res.json();
        const rawAnswer = typeof data.text === 'string' ? data.text.trim() : '';
        if (!rawAnswer) {
          const isArabic = /[\u0600-\u06FF]/.test(query);
          setVoiceError(isArabic ? 'وصل رد فارغ؛ لم يتم حفظ رسالة AI.' : 'The AI response was empty and was not saved.');
          window.setTimeout(() => setVoiceError(null), 4000);
          setCompanionState('TECHNICAL_ERROR');
          setCompanionEmotion('CONFUSED');
          return;
        }

        // Parse emotion tag and clean spoken text only after a real provider response.
        const { emotion, cleanText } = parseCompanionResponse(rawAnswer);
        if (!cleanText.trim()) {
          setVoiceError('وصل رد غير قابل للنطق؛ لم يتم حفظ رسالة AI.');
          window.setTimeout(() => setVoiceError(null), 4000);
          setCompanionState('TECHNICAL_ERROR');
          setCompanionEmotion('CONFUSED');
          return;
        }

        setCompanionEmotion(emotion);

        // Save companion text into history only after a non-empty provider response.
        setChats((prev) => ({
          ...prev,
          [currentChatId]: [
            ...(prev[currentChatId] || []),
            { id: companionMessageId, sender: 'gemini', text: cleanText, emotion },
          ],
        }));

        // Speak response through TTS with live lip sync visemes (Voice-only mode)
        companionVoice.speak(cleanText, {
          onStart: () => {
            setCompanionState('SPEAKING');
            setCurrentSpeechText(cleanText);
          },
          onViseme: (mouthVal, frame) => {
            setVisemeMouthOpen(mouthVal);
            setVisemeFrame(frame || null);
          },
          onEnd: () => {
            setCompanionState('IDLE');
            setVisemeMouthOpen(0);
            setVisemeFrame(null);
            setCurrentSpeechText(null);
          },
          onError: (reason) => {
            const isArabic = /[\u0600-\u06FF]/.test(cleanText);
            const messages: Record<string, string> = {
              'quota-exhausted': isArabic
                ? 'تم استنفاد حصة الصوت مؤقتاً. النص متاح؛ سيعود الصوت عند تجديد الحصة.'
                : 'Voice quota is temporarily exhausted. Text is available.',
              'rate-limit': isArabic
                ? 'خدمة الصوت مشغولة مؤقتاً. النص متاح.'
                : 'Voice service is busy. Text is available.',
              'playback-failed': isArabic ? 'تعذر تشغيل الصوت في المتصفح. انقر على الشاشة لتفعيل الصوت.' : 'Audio playback was blocked by the browser.',
              'not-configured': isArabic ? 'خدمة الصوت غير مهيأة بعد.' : 'Voice service is not configured.',
              timeout: isArabic ? 'انتهت مهلة توليد الصوت.' : 'Voice generation timed out.',
              'consent-required': isArabic ? 'موافقة البالغين مطلوبة لسماع الصوت.' : 'Adult consent is required for audio.',
              'corrupted-audio': isArabic ? 'بيانات الصوت غير صالحة.' : 'Invalid audio data received.',
              unavailable: isArabic ? 'خدمة الصوت غير متوفرة حالياً.' : 'Voice service is unavailable.',
            };
            setVoiceError(messages[reason] || (isArabic ? 'خدمة الصوت غير متوفرة حالياً.' : 'Voice service is unavailable.'));
            window.setTimeout(() => setVoiceError(null), 6000);
          },
        }, { emotion, adultContentConsent: adultConsentGranted });
      }
    } catch (err: unknown) {
      companionVoice.stopSpeaking();
      setCurrentSpeechText(null);
      setCompanionState('TECHNICAL_ERROR');
      setCompanionEmotion('CONFUSED');
      setVisemeMouthOpen(0);
      setVisemeFrame(null);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      const isArabic = /[\u0600-\u06FF]/.test(query);
      const errMsg = isAbort
        ? (isArabic ? 'استغرقت الاستجابة وقتاً أطول من المعتاد، يرجى إعادة المحاولة.' : 'Request timed out. Please try again.')
        : (isArabic ? 'حدث تأخير في الاتصال، يرجى المحاولة ثانية.' : 'Connection issue. Please try again.');
      setVoiceError(errMsg);
      recoveryTimerRef.current = window.setTimeout(() => {
        setVoiceError(null);
        setCompanionState('RECOVERING');
        recoveryTimerRef.current = window.setTimeout(() => {
          recoveryTimerRef.current = null;
          setCompanionState('IDLE');
        }, 850);
      }, 3500);
    } finally {
      setLoading(false);
    }
  }, [loading, currentChatId, adultConsentGranted]);

  const handleToggleMute = useCallback(() => {
    setVoiceMuted((muted) => !muted);
  }, []);

  /**
   * Voice Input Trigger (Microphone Recording)
   */
  const handleToggleVoice = useCallback(() => {
    // Unlock audio context/element on user gesture
    companionVoice.unlockAudio();

    // If companion is speaking, stop speaking immediately
    if (companionState === 'SPEAKING') {
      companionVoice.stopSpeaking();
      setCurrentSpeechText(null);
      setCompanionState('IDLE');
      setVisemeMouthOpen(0);
      setVisemeFrame(null);
    }

    // If currently listening, stop
    if (companionState === 'LISTENING') {
      companionVoice.stopListening();
      setCompanionState('IDLE');
      setInterimTranscript(null);
      return;
    }

    setVoiceError(null);
    setInterimTranscript(null);
    setCompanionState('LISTENING');

    const started = companionVoice.startListening('ar', {
      onStart: () => {
        setCompanionState('LISTENING');
        setInterimTranscript(null);
      },
      onInterim: (text) => {
        setInterimTranscript(text);
      },
      onResult: (transcript) => {
        setInterimTranscript(null);
        if (transcript.trim()) {
          handleCompanionInteraction(transcript.trim());
        } else {
          setCompanionState('IDLE');
        }
      },
      onError: (err) => {
        setCompanionState('IDLE');
        setInterimTranscript(null);
        if (err === 'aborted') return;
        const messagesAr: Record<string, string> = {
          'not-allowed': 'تم رفض إذن الوصول إلى الميكروفون.',
          'service-not-allowed': 'خدمة الميكروفون غير مفعلة على المتصفح.',
          'audio-capture': 'لم يتم العثور على ميكروفون متصل.',
          network: 'حدث انقطاع في الاتصال بالشبكة.',
          'no-speech': 'لم يتم التقاط أي صوت، يرجى التحدث بوضوح.',
          'insecure-context': 'يتطلب الميكروفون اتصالاً آمناً (HTTPS).',
          'language-not-supported': 'لغة الإدخال غير مدعومة.',
          'start-failed': 'تعذر بدء تسجيل الصوت.',
        };
        setVoiceError(messagesAr[err] || 'تعذر تشغيل الميكروفون.');
        setTimeout(() => setVoiceError(null), 5000);
      },
      onEnd: () => {
        setInterimTranscript(null);
        setCompanionState((prev) => (prev === 'LISTENING' ? 'IDLE' : prev));
      },
    });

    if (!started) {
      setCompanionState('IDLE');
      setVoiceError('المايكروفون غير مدعوم في هذا المتصفح.');
      setTimeout(() => setVoiceError(null), 5000);
    }
  }, [companionState, handleCompanionInteraction]);

  const handleStopSpeaking = useCallback(() => {
    companionVoice.stopSpeaking();
    setCurrentSpeechText(null);
    setCompanionState('IDLE');
    setVisemeMouthOpen(0);
    setVisemeFrame(null);
  }, []);

  if (!adultConsentGranted) {
    return (
      <AdultConsentGate
        onAccept={() => {
          setAdultConsentGranted(true);
        }}
      />
    );
  }

  return (
    <div className="aether-app-shell relative w-screen h-screen overflow-hidden bg-[#06030B] text-white flex flex-col font-sans select-none">
      {/* 0. Full-Screen 3D Room & Companion Fixed Canvas Backdrop */}
      {activeView === 'home' && (
        <div className="fixed inset-0 z-0 pointer-events-auto">
          <Suspense fallback={<ChunkLoadingFallback />}>
            <CompanionEnvironment
              companionState={companionState}
              companionEmotion={companionEmotion}
              visemeMouthOpen={visemeMouthOpen}
              visemeFrame={visemeFrame}
              companionModelUrl={primaryCharacterUrl}
              roomModelUrl={primaryEnvironmentUrl}
              currentSpeechText={currentSpeechText}
            />
          </Suspense>
        </div>
      )}

      {/* 1. TOP MINIMAL HUD BAR */}
      <header className="fixed top-0 inset-x-0 h-16 px-4 sm:px-8 z-30 flex items-center justify-between pointer-events-none">
        {/* Left: Quiet Brand Wordmark & Discrete Dev Trigger */}
        <div className="pointer-events-auto flex items-center gap-1.5">
          <button
            onClick={() => navigateTo('home')}
            className="flex items-center gap-2 p-1.5 text-xs font-mono tracking-[4px] text-white/50 hover:text-white transition-colors cursor-pointer uppercase"
            title="Home"
          >
            <span>AETHER</span>
          </button>
          <button
            type="button"
            onClick={() => setIsDevModalOpen(true)}
            className="p-1 rounded text-white/20 hover:text-purple-300 transition-colors cursor-pointer"
            title="Internal 3D Asset Inspection (Shift + D)"
          >
            <Terminal className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Center: Desktop Navigation HUD */}
        <div className="hidden md:flex items-center pointer-events-auto">
          <Navigation
            currentView={activeView}
            onSelectView={navigateTo}
          />
        </div>

        {/* Right: User Authentication Pill */}
        <div className="pointer-events-auto">
          <AuthControl variant="header" />
        </div>
      </header>

      {/* 2. MAIN VIEWPORT AREA */}
      <main className="flex-1 w-full h-full relative overflow-hidden pt-16 pb-3 sm:pb-6 flex flex-col z-10 pointer-events-none">
        {activeView === 'home' && (
          <div className="relative w-full h-full flex flex-col justify-end overflow-hidden pointer-events-none">
            {/* Bottom Floating Interaction Bar (Microphone + Text + Send) */}
            <div
              className={`relative w-full z-20 pointer-events-auto transition-all duration-200 ${
                isComposerFocused ? 'pb-1 sm:pb-3' : 'pb-16 sm:pb-20 md:pb-3'
              }`}
            >
              <ChatTranscript messages={chats[currentChatId] || []} />
              <InteractionBar
                onSendMessage={handleCompanionInteraction}
                onToggleVoice={handleToggleVoice}
                isListening={companionState === 'LISTENING'}
                isSpeaking={companionState === 'SPEAKING'}
                onStopSpeaking={handleStopSpeaking}
                voiceMuted={voiceMuted}
                onToggleMute={handleToggleMute}
                loading={loading || companionState === 'THINKING'}
                voiceError={voiceError}
                interimTranscript={interimTranscript}
                onFocusChange={setIsComposerFocused}
              />
            </div>
          </div>
        )}

        {/* Wardrobe is intentionally separate from the room; chat remains voice-first and has no duplicate page. */}
        {activeView === 'wardrobe' && (
          <Suspense fallback={<ChunkLoadingFallback />}>
            <WardrobeView onBack={() => navigateTo('home')} />
          </Suspense>
        )}

        {activeView === 'about' && (
          <div className="flex-1 overflow-y-auto">
            <Suspense fallback={<ChunkLoadingFallback />}>
              <AboutView onBack={() => navigateTo('home')} />
            </Suspense>
          </div>
        )}

        {activeView === 'support' && (
          <div className="flex-1 overflow-y-auto">
            <Suspense fallback={<ChunkLoadingFallback />}>
              <SupportView onBack={() => navigateTo('home')} />
            </Suspense>
          </div>
        )}
      </main>

      {/* 3. MOBILE FLOATING NAVIGATION HUD (Docked at bottom on mobile) */}
      <div
        className={`fixed bottom-4 inset-x-0 flex justify-center z-30 pointer-events-none md:hidden px-4 transition-all duration-200 ${
          isComposerFocused ? 'opacity-0 translate-y-6 pointer-events-none' : 'opacity-100 translate-y-0'
        }`}
      >
        <Navigation
          currentView={activeView}
          onSelectView={navigateTo}
        />
      </div>

      {/* 4. ISOLATED DEVELOPER MODE INSPECTION MODAL (Hidden from end users) */}
      <Suspense fallback={null}>
        <DeveloperInspectionModal
          isOpen={isDevModalOpen}
          onClose={() => setIsDevModalOpen(false)}
        />
      </Suspense>
    </div>
  );
}
