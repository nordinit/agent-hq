'use client';

import { extensions } from '@/features/extensions';

import { useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, ArrowRight, CheckCircle2, Loader2, Sparkles, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  GETTING_STARTED_CHANGED_EVENT,
  INITIAL_GETTING_STARTED_SNAPSHOT,
  GETTING_STARTED_PARTS,
  beginGettingStartedGuide,
  completeGettingStartedPart,
  dismissGettingStartedGuide,
  getGettingStartedPart,
  getGettingStartedSnapshot,
  getNextGettingStartedPart,
  setGettingStartedStep,
  type GettingStartedSnapshot,
  type GettingStartedStep,
} from '@/lib/gettingStarted';

type FocusRect = { top: number; left: number; width: number; height: number };

const CARD_WIDTH = 380;
const CARD_HEIGHT_ESTIMATE = 220;
const VIEWPORT_MARGIN = 24;
const MOBILE_VIEWPORT_MARGIN = 16;
const MOBILE_BREAKPOINT = 640;
const FOCUS_PADDING = 14;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

// Hidden panels (for example the chat pane on a phone) still match their selector but
// measure zero, so only an element with a visible size counts as the spotlight target.
function findStepTarget(step: GettingStartedStep): HTMLElement | null {
  for (const selector of step.selectors) {
    const element = document.querySelector(selector) as HTMLElement | null;
    if (!element) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return element;
  }
  return null;
}

function expandRect(rect: FocusRect): FocusRect {
  return {
    top: Math.max(0, rect.top - FOCUS_PADDING),
    left: Math.max(0, rect.left - FOCUS_PADDING),
    width: rect.width + FOCUS_PADDING * 2,
    height: rect.height + FOCUS_PADDING * 2,
  };
}

export default function GettingStartedGuide() {
  const router = useRouter();
  const pathname = usePathname();
  // Render the same first frame on server and client. The effect restores browser progress.
  const [snapshot, setSnapshot] = useState(INITIAL_GETTING_STARTED_SNAPSHOT);
  const [targetRect, setTargetRect] = useState<FocusRect | null>(null);
  const [cardHeight, setCardHeight] = useState(CARD_HEIGHT_ESTIMATE);
  const measureFrameRef = useRef<number | null>(null);
  const retryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrolledStepRef = useRef<string | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  const isActive = snapshot.status === 'active';
  const isChoosing = snapshot.status === 'choosing';
  const part = getGettingStartedPart(snapshot.partId);
  const step = isActive ? part.steps[snapshot.stepIndex] ?? null : null;

  useEffect(() => {
    const syncFromStorage = () => setSnapshot(getGettingStartedSnapshot());
    syncFromStorage();
    window.addEventListener(GETTING_STARTED_CHANGED_EVENT, syncFromStorage as EventListener);
    return () => window.removeEventListener(GETTING_STARTED_CHANGED_EVENT, syncFromStorage as EventListener);
  }, []);

  useEffect(() => {
    if (!isActive || !step) return;
    if (pathname !== step.route) {
      router.push(step.route);
    }
  }, [isActive, pathname, router, step]);

  useEffect(() => {
    if (!isChoosing) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismissGettingStartedGuide();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isChoosing]);

  useEffect(() => {
    if (!isActive || !step || pathname !== step.route) {
      setTargetRect(null);
      return;
    }

    const measureTarget = () => {
      const target = findStepTarget(step);
      if (!target) {
        setTargetRect(null);
        retryTimeoutRef.current = setTimeout(() => {
          measureFrameRef.current = requestAnimationFrame(measureTarget);
        }, 120);
        return;
      }

      const rect = target.getBoundingClientRect();
      const nextRect = {
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      };
      setTargetRect(nextRect);

      // Bring the target into view once per step; re-scrolling on every scroll event would
      // fight a reader scrolling through a target taller than the viewport.
      const stepKey = `${snapshot.partId}:${snapshot.stepIndex}`;
      if (scrolledStepRef.current !== stepKey) {
        scrolledStepRef.current = stepKey;
        const isTall = rect.height > window.innerHeight - 160;
        const isOffscreen = isTall
          ? rect.top < 0 || rect.top > window.innerHeight - 160
          : rect.top < 80 || rect.bottom > window.innerHeight - 80;
        if (isOffscreen) {
          target.scrollIntoView({ block: isTall ? 'start' : 'center', behavior: 'smooth' });
        }
      }
    };

    const handleLayoutChange = () => {
      if (measureFrameRef.current != null) cancelAnimationFrame(measureFrameRef.current);
      measureFrameRef.current = requestAnimationFrame(measureTarget);
    };

    handleLayoutChange();
    window.addEventListener('resize', handleLayoutChange);
    window.addEventListener('scroll', handleLayoutChange, true);

    return () => {
      window.removeEventListener('resize', handleLayoutChange);
      window.removeEventListener('scroll', handleLayoutChange, true);
      if (measureFrameRef.current != null) cancelAnimationFrame(measureFrameRef.current);
      if (retryTimeoutRef.current) clearTimeout(retryTimeoutRef.current);
    };
  }, [isActive, pathname, snapshot.partId, snapshot.stepIndex, step]);

  useEffect(() => {
    if (!isActive) return;

    const measureCard = () => {
      const nextHeight = cardRef.current?.getBoundingClientRect().height ?? CARD_HEIGHT_ESTIMATE;
      setCardHeight((current) => (Math.abs(current - nextHeight) < 1 ? current : nextHeight));
    };

    measureCard();

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measureCard);
      return () => window.removeEventListener('resize', measureCard);
    }

    const observer = new ResizeObserver(measureCard);
    if (cardRef.current) observer.observe(cardRef.current);
    window.addEventListener('resize', measureCard);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measureCard);
    };
  }, [isActive, snapshot.stepIndex, pathname]);

  const focusRect = useMemo(() => (targetRect ? expandRect(targetRect) : null), [targetRect]);

  const cardStyle = useMemo(() => {
    if (!focusRect || typeof window === 'undefined') {
      return {
        top: '50%',
        left: '50%',
        transform: 'translate(-50%, -50%)',
      } as const;
    }

    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const margin = viewportWidth < MOBILE_BREAKPOINT ? MOBILE_VIEWPORT_MARGIN : VIEWPORT_MARGIN;
    const cardWidth = Math.min(CARD_WIDTH, viewportWidth - margin * 2);
    const spaceLeft = focusRect.left;
    const spaceRight = viewportWidth - (focusRect.left + focusRect.width);
    const spaceAbove = focusRect.top;
    const spaceBelow = viewportHeight - (focusRect.top + focusRect.height);
    const canPlaceLeft = spaceLeft >= cardWidth + margin + 18;
    const canPlaceRight = spaceRight >= cardWidth + margin + 18;
    const placeBelow = spaceBelow >= cardHeight + margin || spaceBelow >= spaceAbove;

    if (canPlaceLeft || canPlaceRight) {
      const preferredSide = step?.preferredCardSide;
      const shouldPlaceLeft = preferredSide === 'left'
        ? canPlaceLeft || !canPlaceRight
        : preferredSide === 'right'
          ? !canPlaceRight && canPlaceLeft
          : canPlaceLeft;
      const left = shouldPlaceLeft
        ? clamp(focusRect.left - cardWidth - 18, margin, viewportWidth - cardWidth - margin)
        : clamp(focusRect.left + focusRect.width + 18, margin, viewportWidth - cardWidth - margin);

      const top = clamp(
        focusRect.top + focusRect.height / 2 - cardHeight / 2,
        margin,
        viewportHeight - cardHeight - margin,
      );

      return { top, left } as const;
    }

    const top = placeBelow
      ? clamp(focusRect.top + focusRect.height + 18, margin, viewportHeight - cardHeight - margin)
      : clamp(focusRect.top - cardHeight - 18, margin, viewportHeight - cardHeight - margin);

    const left = clamp(
      focusRect.left + focusRect.width / 2 - cardWidth / 2,
      margin,
      viewportWidth - cardWidth - margin,
    );

    return { top, left } as const;
  }, [cardHeight, focusRect, step]);

  if (isChoosing) {
    return <GettingStartedChooser completedParts={snapshot.completedParts} />;
  }

  if (!isActive || !step) return null;

  const stepNumber = snapshot.stepIndex + 1;
  const totalSteps = part.steps.length;
  const isLastStep = snapshot.stepIndex >= totalSteps - 1;
  const nextPart = getNextGettingStartedPart(part.id);
  const waitingForRoute = pathname !== step.route;

  const handleNext = () => {
    if (isLastStep) {
      completeGettingStartedPart();
      return;
    }
    setGettingStartedStep(snapshot.stepIndex + 1);
  };

  const handleStartNextPart = () => {
    if (!nextPart) return;
    completeGettingStartedPart();
    beginGettingStartedGuide(nextPart.id);
  };

  const handleBack = () => {
    if (snapshot.stepIndex <= 0) return;
    setGettingStartedStep(snapshot.stepIndex - 1);
  };

  const overlayStyle = 'fixed bg-black/60 z-[70]';

  return (
    <>
      {focusRect ? (
        <>
          <div className={overlayStyle} style={{ top: 0, left: 0, width: '100%', height: focusRect.top }} />
          <div className={overlayStyle} style={{ top: focusRect.top, left: 0, width: focusRect.left, height: focusRect.height }} />
          <div className={overlayStyle} style={{ top: focusRect.top, left: focusRect.left + focusRect.width, right: 0, height: focusRect.height }} />
          <div className={overlayStyle} style={{ top: focusRect.top + focusRect.height, left: 0, width: '100%', bottom: 0 }} />
          <div
            className="fixed z-[71] rounded-2xl border-2 border-amber-400 shadow-[0_0_0_1px_rgba(251,191,36,0.25),0_0_35px_rgba(251,191,36,0.2)] pointer-events-none"
            style={focusRect}
          />
        </>
      ) : (
        <div className="fixed inset-0 bg-black/60 z-[70]" />
      )}

      <div
        ref={cardRef}
        className="fixed z-[72] flex max-h-[calc(100vh-48px)] w-[min(380px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-slate-500 bg-slate-950 ring-1 ring-black/60 shadow-2xl shadow-black/80 pointer-events-auto"
        style={cardStyle}
      >
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-700/60">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.2em] text-amber-400/90">
              <Sparkles className="w-3.5 h-3.5" />
              Getting Started · {part.label}: {part.title}
            </div>
            <h2 className="mt-2 text-lg font-semibold text-white">{step.title}</h2>
            <p className="mt-1 text-xs text-slate-400">
              Step {stepNumber} of {totalSteps}
            </p>
          </div>
          <button
            onClick={dismissGettingStartedGuide}
            className="mt-0.5 rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-800 hover:text-white"
            aria-label="Skip tutorial"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto px-5 py-4">
          {waitingForRoute ? (
            <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
              <Loader2 className="w-4 h-4 text-amber-400 animate-spin" />
              Opening {step.pageLabel}…
            </div>
          ) : (
            <p className="text-sm leading-relaxed font-medium text-white">{step.description}</p>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 px-5 py-4 border-t border-slate-700/60">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              onClick={handleBack}
              disabled={snapshot.stepIndex === 0 || waitingForRoute}
            >
              <ArrowLeft className="w-4 h-4" />
              Back
            </Button>
            {isLastStep && nextPart ? (
              <Button variant="ghost" onClick={handleStartNextPart} disabled={waitingForRoute}>
                Start {nextPart.label}
              </Button>
            ) : !isLastStep && (
              <Button variant="ghost" onClick={dismissGettingStartedGuide} aria-label="Skip tutorial">
                Skip
              </Button>
            )}
          </div>

          <Button variant="primary" onClick={handleNext} disabled={waitingForRoute}>
            {step.continueLabel ?? 'Continue'}
            <ArrowRight className="w-4 h-4" />
          </Button>
        </div>
      </div>
    </>
  );
}

function GettingStartedChooser({ completedParts }: { completedParts: GettingStartedSnapshot['completedParts'] }) {
  return (
    <>
      <div className="fixed inset-0 bg-black/60 z-[70]" onClick={dismissGettingStartedGuide} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="getting-started-chooser-title"
        className="fixed left-1/2 top-1/2 z-[72] flex max-h-[calc(100vh-32px)] w-[min(460px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-slate-500 bg-slate-950 ring-1 ring-black/60 shadow-2xl shadow-black/80"
      >
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-700/60">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.2em] text-amber-400/90">
              <Sparkles className="w-3.5 h-3.5" />
              Getting Started
            </div>
            <h2 id="getting-started-chooser-title" className="mt-2 text-lg font-semibold text-white">Choose a tutorial</h2>
            <p className="mt-1 text-xs text-slate-400">{extensions.workflowAction ? 'Build a workflow or learn the basics in Part 1.' : 'New to Agent HQ? Start with Part 1.'}</p>
            <a href="https://github.com/nordinit/agent-hq/blob/main/docs/getting-started.md" target="_blank" rel="noreferrer" className="text-xs text-amber-300 underline">
              Read the written walkthrough
            </a>
          </div>
          <button
            onClick={dismissGettingStartedGuide}
            className="mt-0.5 rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-800 hover:text-white"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3 overflow-y-auto px-5 py-4">
          {extensions.workflowAction && <Link href={extensions.workflowAction.href()} onClick={dismissGettingStartedGuide}
            className="block rounded-xl border border-amber-400/40 bg-amber-500/10 p-4 transition-colors hover:border-amber-400">
            <span className="flex items-center gap-2 text-sm font-semibold text-amber-300">
              <Sparkles size={16} /> {extensions.workflowAction.label} <ArrowRight size={15} />
            </span>
            <span className="mt-1 block text-sm text-slate-300">{extensions.workflowAction.description}</span>
          </Link>}
          {GETTING_STARTED_PARTS.map(part => {
            const completed = completedParts.includes(part.id);
            return (
              <button
                key={part.id}
                type="button"
                onClick={() => beginGettingStartedGuide(part.id)}
                className="group w-full rounded-xl border border-slate-700 bg-slate-900/70 p-4 text-left transition-colors hover:border-amber-500/60 hover:bg-slate-900"
              >
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-white">
                    {part.label}: {part.title}
                  </p>
                  {completed && (
                    <span className="inline-flex items-center gap-1 text-xs text-green-300">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Completed
                    </span>
                  )}
                </div>
                <p className="mt-1 text-sm text-slate-300">{part.summary}</p>
                <div className="mt-3 flex items-center justify-between text-xs">
                  <span className="text-slate-500">{part.steps.length} steps</span>
                  <span className="inline-flex items-center gap-1 font-medium text-amber-300 group-hover:text-amber-200">
                    {completed ? 'Replay' : 'Start'}
                    <ArrowRight className="w-3.5 h-3.5" />
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}
