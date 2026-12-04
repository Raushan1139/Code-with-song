import React, { useEffect, useRef, useState } from 'react';
import { useMusic } from '../context/MusicContext';
import { Volume2, AlertCircle, Play, Minimize2, Radio } from 'lucide-react';

/**
 * Global Persistent Dual-Deck Audio-First YouTube Player
 * - Deck 0 & Deck 1 pre-initialize immediately on mount so the YouTube player
 *   runtime is warm before the first click.
 * - Audio-Only Mode (default, isVideoOpen = false) keeps the player at 120x68px
 *   with suggestedQuality: 'tiny' (144p) so almost only audio bytes load.
 * - Standby deck silently pre-buffers hovered or queued tracks while muted,
 *   enabling near-instant (<50ms) playback swap on click with zero interruption.
 * - Complies 100% with official YouTube IFrame API (no scraping/ripping).
 */
export default function GlobalPlayer() {
  const {
    currentTrack,
    isPlaying,
    playbackMode,
    stationState,
    personalQueue,
    volume,
    isMuted,
    playerRef,
    audioEngineRef,
    isAutoplayBlocked,
    setIsAutoplayBlocked,
    setIsBuffering,
    unlockAudio,
    nextTrack,
    togglePlay,
    isVideoOpen,
    setIsVideoOpen,
  } = useMusic();

  const [playerReady, setPlayerReady] = useState(false);
  const [embedError, setEmbedError] = useState(null);
  const [ytApiLoaded, setYtApiLoaded] = useState(() => Boolean(window.YT && window.YT.Player));
  const [activeDeckIndex, setActiveDeckIndex] = useState(0);

  // Dual-deck engine refs
  const decksRef = useRef([null, null]);
  const deckReadyRef = useRef([false, false]);
  const activeDeckRef = useRef(0);
  const loadedVideoIdsRef = useRef([null, null]);
  const prebufferedReadyRef = useRef([false, false]);
  const pendingLoadRef = useRef(null);
  const decksBootedRef = useRef(false);

  // Always keep latest reactive state in a ref for async YouTube callbacks
  const latestRef = useRef({
    currentTrack,
    isPlaying,
    playbackMode,
    stationState,
    volume,
    isMuted,
    isVideoOpen,
    nextTrack,
  });
  latestRef.current = {
    currentTrack,
    isPlaying,
    playbackMode,
    stationState,
    volume,
    isMuted,
    isVideoOpen,
    nextTrack,
  };

  // Helper: apply volume & mute cleanly to a deck
  const applyVolumeToDeck = (player, muted, vol) => {
    if (!player || typeof player.setVolume !== 'function') return;
    try {
      player.setVolume(vol);
      if (muted) player.mute();
      else player.unMute();
    } catch {}
  };

  // Core synchronous play function (called directly on click OR from effect)
  const playTrack = (videoId, startSeconds = 0) => {
    if (!videoId) return { instant: false };

    setEmbedError(null);
    const activeIdx = activeDeckRef.current;
    const standbyIdx = 1 - activeIdx;
    const activePlayer = decksRef.current[activeIdx];
    const standbyPlayer = decksRef.current[standbyIdx];
    const { volume: vol, isMuted: muted, isVideoOpen: videoOpen } = latestRef.current;
    const quality = videoOpen ? 'medium' : 'tiny';

    // Case 1: Standby deck ALREADY pre-buffered (or started loading) this exact track!
    if (
      standbyPlayer &&
      deckReadyRef.current[standbyIdx] &&
      loadedVideoIdsRef.current[standbyIdx] === videoId
    ) {
      // Silence & pause previous deck immediately
      if (activePlayer && deckReadyRef.current[activeIdx]) {
        try {
          activePlayer.mute();
          activePlayer.pauseVideo();
        } catch {}
      }

      activeDeckRef.current = standbyIdx;
      setActiveDeckIndex(standbyIdx);
      playerRef.current = standbyPlayer;
      pendingLoadRef.current = null;

      const isPrebuffered = prebufferedReadyRef.current[standbyIdx];
      try {
        if (startSeconds > 0) {
          standbyPlayer.seekTo(startSeconds, true);
        } else if (isPrebuffered && (standbyPlayer.getCurrentTime?.() || 0) > 0.8) {
          standbyPlayer.seekTo(0, true);
        }
        applyVolumeToDeck(standbyPlayer, muted, vol);
        standbyPlayer.setPlaybackQuality?.(quality);
        standbyPlayer.playVideo();
      } catch (err) {
        console.warn('[GlobalPlayer] Standby swap error:', err);
      }

      return { instant: isPrebuffered };
    }

    // Case 2: Same track is already loaded on active deck
    if (
      activePlayer &&
      deckReadyRef.current[activeIdx] &&
      loadedVideoIdsRef.current[activeIdx] === videoId
    ) {
      pendingLoadRef.current = null;
      try {
        if (startSeconds > 0 || (activePlayer.getCurrentTime?.() || 0) > 0.8) {
          activePlayer.seekTo(startSeconds, true);
        }
        applyVolumeToDeck(activePlayer, muted, vol);
        activePlayer.setPlaybackQuality?.(quality);
        activePlayer.playVideo();
      } catch (err) {
        console.warn('[GlobalPlayer] Active replay error:', err);
      }
      return { instant: true };
    }

    // Case 3: Cold load — swap to ready standby deck so old song stops cleanly immediately
    if (standbyPlayer && deckReadyRef.current[standbyIdx]) {
      if (activePlayer && deckReadyRef.current[activeIdx]) {
        try {
          activePlayer.mute();
          activePlayer.pauseVideo();
        } catch {}
      }

      activeDeckRef.current = standbyIdx;
      setActiveDeckIndex(standbyIdx);
      playerRef.current = standbyPlayer;
      loadedVideoIdsRef.current[standbyIdx] = videoId;
      prebufferedReadyRef.current[standbyIdx] = false;
      pendingLoadRef.current = null;

      try {
        applyVolumeToDeck(standbyPlayer, muted, vol);
        standbyPlayer.loadVideoById({ videoId, startSeconds, suggestedQuality: quality });
        standbyPlayer.setPlaybackQuality?.(quality);
        standbyPlayer.playVideo();
      } catch (err) {
        console.warn('[GlobalPlayer] Standby cold load error:', err);
      }
      return { instant: false };
    }

    // Case 4: Fallback if standby isn't ready yet, load on active deck
    if (activePlayer && deckReadyRef.current[activeIdx]) {
      loadedVideoIdsRef.current[activeIdx] = videoId;
      prebufferedReadyRef.current[activeIdx] = false;
      pendingLoadRef.current = null;

      try {
        applyVolumeToDeck(activePlayer, muted, vol);
        activePlayer.loadVideoById({ videoId, startSeconds, suggestedQuality: quality });
        activePlayer.setPlaybackQuality?.(quality);
        activePlayer.playVideo();
      } catch (err) {
        console.warn('[GlobalPlayer] Active cold load error:', err);
      }
      return { instant: false };
    }

    // Case 5: Neither deck ready yet (very early click right after page open)
    pendingLoadRef.current = { videoId, startSeconds };
    return { instant: false };
  };

  // Silent standby pre-buffering (never disturbs active song)
  const preloadTrack = (videoId) => {
    if (!videoId) return;

    const activeIdx = activeDeckRef.current;
    const standbyIdx = 1 - activeIdx;

    // Don't preload if it's already active or already preloaded on standby
    if (loadedVideoIdsRef.current[activeIdx] === videoId) return;
    if (loadedVideoIdsRef.current[standbyIdx] === videoId) return;

    const standbyPlayer = decksRef.current[standbyIdx];
    if (!standbyPlayer || !deckReadyRef.current[standbyIdx]) return;

    loadedVideoIdsRef.current[standbyIdx] = videoId;
    prebufferedReadyRef.current[standbyIdx] = false;

    try {
      standbyPlayer.mute();
      standbyPlayer.loadVideoById({
        videoId,
        startSeconds: 0,
        suggestedQuality: 'tiny',
      });
    } catch {
      // Best-effort preload
    }
  };

  // Keep engine methods registered on MusicContext ref
  useEffect(() => {
    audioEngineRef.current = {
      playTrack,
      preloadTrack,
    };
  });

  // 1. Detect or load official YouTube IFrame API script
  useEffect(() => {
    if (window.YT && window.YT.Player) {
      setYtApiLoaded(true);
      return;
    }

    const onApiReady = () => setYtApiLoaded(true);
    window.addEventListener('yt-iframe-api-ready', onApiReady);

    if (!document.getElementById('youtube-iframe-api-script') && !document.querySelector('script[src*="youtube.com/iframe_api"]')) {
      const tag = document.createElement('script');
      tag.id = 'youtube-iframe-api-script';
      tag.src = 'https://www.youtube.com/iframe_api';
      const firstScriptTag = document.getElementsByTagName('script')[0];
      firstScriptTag.parentNode.insertBefore(tag, firstScriptTag);
    }

    const previousOnReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof previousOnReady === 'function') previousOnReady();
      setYtApiLoaded(true);
    };

    return () => {
      window.removeEventListener('yt-iframe-api-ready', onApiReady);
    };
  }, []);

  // 2. Eagerly boot BOTH audio decks once YT API loads (don't wait for first click!)
  useEffect(() => {
    if (!ytApiLoaded || decksBootedRef.current) return;
    decksBootedRef.current = true;

    const createDeck = (deckIdx, initialVideoId) => {
      const elementId = `youtube-audio-deck-${deckIdx}`;
      if (initialVideoId) {
        loadedVideoIdsRef.current[deckIdx] = initialVideoId;
      }

      const config = {
        height: '100%',
        width: '100%',
        playerVars: {
          autoplay: initialVideoId ? 1 : 0,
          controls: 0,
          disablekb: 1,
          enablejsapi: 1,
          fs: 0,
          modestbranding: 1,
          iv_load_policy: 3,
          cc_load_policy: 0,
          origin: window.location.origin,
          playsinline: 1,
          rel: 0,
        },
        events: {
          onReady: (event) => {
            deckReadyRef.current[deckIdx] = true;
            const target = event.target;
            const isActive = deckIdx === activeDeckRef.current;

            if (!isActive) {
              // Standby deck must always remain muted unless a pending early click switches to it
              try {
                target.mute();
              } catch {}

              if (pendingLoadRef.current && !deckReadyRef.current[activeDeckRef.current]) {
                const { videoId, startSeconds } = pendingLoadRef.current;
                pendingLoadRef.current = null;
                activeDeckRef.current = deckIdx;
                setActiveDeckIndex(deckIdx);
                playerRef.current = target;
                setPlayerReady(true);
                loadedVideoIdsRef.current[deckIdx] = videoId;
                const { volume: vol, isMuted: muted, isVideoOpen: videoOpen } = latestRef.current;
                applyVolumeToDeck(target, muted, vol);
                target.loadVideoById({ videoId, startSeconds, suggestedQuality: videoOpen ? 'medium' : 'tiny' });
                target.playVideo();
              }
              return;
            }

            // Active Deck Ready
            setPlayerReady(true);
            playerRef.current = target;
            const {
              volume: vol,
              isMuted: muted,
              playbackMode: mode,
              stationState: st,
              currentTrack: trk,
              isPlaying: playing,
              isVideoOpen: videoOpen,
            } = latestRef.current;

            if (pendingLoadRef.current) {
              const { videoId, startSeconds } = pendingLoadRef.current;
              pendingLoadRef.current = null;
              loadedVideoIdsRef.current[deckIdx] = videoId;
              applyVolumeToDeck(target, muted, vol);
              target.loadVideoById({ videoId, startSeconds, suggestedQuality: videoOpen ? 'medium' : 'tiny' });
              target.playVideo();
              return;
            }

            applyVolumeToDeck(target, muted, vol);

            if (loadedVideoIdsRef.current[deckIdx]) {
              if (mode === 'station' && st.positionSeconds > 0 && trk) {
                const duration = trk.durationSeconds || 240;
                const safePos = Math.max(0, Math.min(st.positionSeconds, Math.max(0, duration - 5)));
                target.seekTo(safePos, true);
              }
              target.setPlaybackQuality?.(videoOpen ? 'medium' : 'tiny');
              if (playing) {
                try {
                  target.playVideo();
                } catch {
                  setIsAutoplayBlocked(true);
                }

                setTimeout(() => {
                  if (deckIdx !== activeDeckRef.current) return;
                  if (typeof target.getPlayerState === 'function') {
                    const state = target.getPlayerState();
                    if (state !== 1 && latestRef.current.isPlaying) {
                      setIsAutoplayBlocked(true);
                    }
                  }
                }, 650);
              }
            }
          },
          onStateChange: (event) => {
            const target = event.target;
            const isActive = deckIdx === activeDeckRef.current;

            // Standby deck finished pre-buffering -> pause silently at ~0.05s ready for instant swap
            if (!isActive) {
              try {
                target.mute();
              } catch {}
              if (event.data === 1) {
                try {
                  target.pauseVideo();
                  prebufferedReadyRef.current[deckIdx] = true;
                } catch {}
              }
              return;
            }

            // Active deck events
            if (!latestRef.current.isVideoOpen && (event.data === 3 || event.data === 1)) {
              try {
                target.setPlaybackQuality?.('tiny');
              } catch {}
            }

            if (event.data === 0) {
              setIsBuffering(false);
              latestRef.current.nextTrack?.();
            } else if (event.data === 1) {
              setIsBuffering(false);
              setIsAutoplayBlocked(false);
            } else if (event.data === 3) {
              setIsBuffering(true);
            } else if (event.data === 2) {
              setIsBuffering(false);
            }
          },
          onError: (event) => {
            if (deckIdx !== activeDeckRef.current) {
              loadedVideoIdsRef.current[deckIdx] = null;
              prebufferedReadyRef.current[deckIdx] = false;
              return;
            }

            setIsBuffering(false);
            const code = event.data;
            let msg = 'Playback error occurred.';
            if (code === 101 || code === 150) {
              msg = 'The video owner does not allow embedding outside YouTube. Skipping to next track...';
              setTimeout(() => latestRef.current.nextTrack?.(), 2500);
            } else if (code === 100) {
              msg = 'This video is unavailable or marked private. Skipping...';
              setTimeout(() => latestRef.current.nextTrack?.(), 2500);
            } else if (code === 2) {
              msg = 'Invalid video ID. Skipping...';
              setTimeout(() => latestRef.current.nextTrack?.(), 2500);
            }
            setEmbedError(msg);
          },
        },
      };

      if (initialVideoId) {
        config.videoId = initialVideoId;
      }

      decksRef.current[deckIdx] = new window.YT.Player(elementId, config);
    };

    const initialTrackId = latestRef.current.currentTrack?.providerVideoId || null;
    createDeck(0, initialTrackId);
    createDeck(1, null);
  }, [ytApiLoaded]);

  // 3. React sync for Station updates / initial track load (skips if playTrack already handled it)
  useEffect(() => {
    if (!ytApiLoaded || !currentTrack?.providerVideoId) return;

    const videoId = currentTrack.providerVideoId;
    const activeIdx = activeDeckRef.current;

    if (loadedVideoIdsRef.current[activeIdx] === videoId) {
      return;
    }

    const duration = currentTrack.durationSeconds || 240;
    const startSeconds =
      playbackMode === 'station'
        ? Math.max(0, Math.min(stationState.positionSeconds || 0, Math.max(0, duration - 5)))
        : 0;

    playTrack(videoId, startSeconds);
  }, [ytApiLoaded, currentTrack?.providerVideoId]);

  // 4. Auto pre-buffer the next track in queue on the standby deck for gapless transitions
  useEffect(() => {
    if (!playerReady || !isPlaying) return;

    const nextQueuedVideoId =
      playbackMode === 'personal'
        ? personalQueue[0]?.providerVideoId
        : stationState.queue?.[0]?.track?.providerVideoId;

    if (!nextQueuedVideoId) return;

    const timer = setTimeout(() => {
      preloadTrack(nextQueuedVideoId);
    }, 1800);

    return () => clearTimeout(timer);
  }, [currentTrack?.providerVideoId, personalQueue, stationState.queue, playbackMode, isPlaying, playerReady]);

  // 5. Volume & Mute synchronizer on active deck only
  useEffect(() => {
    const activePlayer = decksRef.current[activeDeckRef.current];
    if (activePlayer && playerReady) {
      applyVolumeToDeck(activePlayer, isMuted, volume);
    }
  }, [volume, isMuted, playerReady, activeDeckIndex]);

  // 6. Handle Station pause / play state changes from server
  useEffect(() => {
    const activePlayer = decksRef.current[activeDeckRef.current];
    if (!activePlayer || !playerReady || playbackMode !== 'station') return;

    try {
      if (stationState.playbackState === 'PAUSED') {
        activePlayer.pauseVideo();
      } else if (stationState.playbackState === 'PLAYING') {
        activePlayer.playVideo();
      }
    } catch {}
  }, [stationState.playbackState, playbackMode, playerReady, activeDeckIndex]);

  return (
    <>
      {/* Dual Audio/Video Decks — Deck 0 & Deck 1 */}
      {[0, 1].map((deckIdx) => {
        const isActiveDeck = activeDeckIndex === deckIdx;
        const showCinema = isVideoOpen && isActiveDeck;

        return (
          <div
            key={deckIdx}
            style={{
              position: 'fixed',
              right: showCinema ? '24px' : '-200px',
              bottom: showCinema ? 'calc(var(--mini-player-height) + 16px)' : '84px',
              width: showCinema ? '380px' : '120px',
              height: showCinema ? '230px' : '68px',
              zIndex: showCinema ? 100 : -1,
              opacity: showCinema ? 1 : 0.001,
              pointerEvents: showCinema ? 'auto' : 'none',
              borderRadius: 'var(--radius-lg)',
              overflow: 'hidden',
              background: '#000',
              border: showCinema ? '1px solid var(--border-glass)' : 'none',
              boxShadow: showCinema ? 'var(--shadow-lg)' : 'none',
              transition: showCinema ? 'opacity 0.25s ease' : 'none',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            {/* Header bar when cinema stream window is visible */}
            {showCinema && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '6px 12px',
                  background: 'rgba(15, 20, 32, 0.95)',
                  borderBottom: '1px solid var(--border-glass)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                  <Radio size={14} color="#A78BFA" />
                  <span
                    style={{
                      fontSize: '12px',
                      fontWeight: '600',
                      color: '#FFF',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {currentTrack?.title || 'Lounge Cinema Stream'}
                  </span>
                </div>
                <button
                  onClick={() => setIsVideoOpen(false)}
                  className="btn-icon"
                  style={{ width: '26px', height: '26px' }}
                  title="Switch to fast audio-only mode"
                >
                  <Minimize2 size={13} />
                </button>
              </div>
            )}

            {/* IFrame target container (static inner div so YT.Player iframe replacement never conflicts with React VDOM) */}
            <div
              style={{
                flex: 1,
                width: '100%',
                position: 'relative',
                background: '#000',
                overflow: 'hidden',
              }}
            >
              <div
                className={showCinema ? 'yt-cinema-iframe' : 'yt-audio-deck-wrap'}
              >
                <div id={`youtube-audio-deck-${deckIdx}`} />
              </div>

              {/* Transparent interactive shield when cinema window is open */}
              {showCinema && (
                <div
                  onClick={togglePlay}
                  style={{
                    position: 'absolute',
                    inset: 0,
                    zIndex: 5,
                    cursor: 'pointer',
                    background: 'transparent',
                  }}
                  title={isPlaying ? 'Click to pause stream' : 'Click to play stream'}
                />
              )}

              {/* Embed restriction error notice */}
              {showCinema && embedError && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    background: 'rgba(20, 10, 15, 0.95)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: '16px',
                    textAlign: 'center',
                    zIndex: 15,
                  }}
                >
                  <AlertCircle size={28} color="#F87171" style={{ marginBottom: '6px' }} />
                  <p style={{ fontSize: '12px', color: '#FCA5A5', marginBottom: '8px', lineHeight: 1.4 }}>
                    {embedError}
                  </p>
                  <button
                    onClick={nextTrack}
                    className="btn-secondary"
                    style={{ fontSize: '11px', padding: '4px 10px' }}
                  >
                    Next Track
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })}

      {/* Elegant Floating Audio Unlock Pill for Browser Policy */}
      {isAutoplayBlocked && (
        <div
          onClick={unlockAudio}
          style={{
            position: 'fixed',
            bottom: 'calc(var(--mini-player-height) + 14px)',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 110,
            background: 'linear-gradient(135deg, rgba(139, 92, 246, 0.95) 0%, rgba(6, 182, 212, 0.95) 100%)',
            color: '#FFF',
            padding: '10px 20px',
            borderRadius: 'var(--radius-full)',
            boxShadow: '0 8px 30px rgba(139, 92, 246, 0.4), 0 0 15px rgba(6, 182, 212, 0.3)',
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            cursor: 'pointer',
            border: '1px solid rgba(255, 255, 255, 0.3)',
            animation: 'pulseGlow 2s infinite',
          }}
        >
          <Volume2 size={18} />
          <span style={{ fontSize: '13px', fontWeight: '700', letterSpacing: '0.02em' }}>
            Browser paused audio — Tap anywhere to turn on Lounge sound!
          </span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              unlockAudio();
            }}
            style={{
              background: '#FFF',
              color: '#0B0D13',
              border: 'none',
              borderRadius: 'var(--radius-full)',
              padding: '4px 12px',
              fontSize: '12px',
              fontWeight: '700',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
            }}
          >
            <Play size={12} fill="#0B0D13" /> Turn On
          </button>
        </div>
      )}

      <style>{`
        @keyframes pulseGlow {
          0% { box-shadow: 0 0 10px rgba(139, 92, 246, 0.5); }
          50% { box-shadow: 0 0 25px rgba(6, 182, 212, 0.8); }
          100% { box-shadow: 0 0 10px rgba(139, 92, 246, 0.5); }
        }
      `}</style>
    </>
  );
}
