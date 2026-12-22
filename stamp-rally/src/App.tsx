import { useState, useEffect, useRef } from 'react';
import { generateSecretKey, getPublicKey, SimplePool, finalizeEvent, type EventTemplate } from 'nostr-tools';
import L from 'leaflet';

declare global {
  interface Window {
    nostr?: {
      getPublicKey(): Promise<string>;
      signEvent(event: EventTemplate): Promise<any>;
    };
    confetti?: (options?: any) => void;
  }
}

// データ保持力と安定性の高い国内・海外リレー構成
const RELAYS = [
  'wss://yabu.me',
  'wss://r.kojira.io',
  'wss://relay-jp.nostr.wirednet.jp',
  'wss://relay.nostr.wirednet.jp',
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://nostr.oxtr.dev',
  'wss://relay.nostr.band'
];

// SimplePoolは1つを共有する。fetchごとに作ると接続もイベント重複排除も毎回リセットされる
const pool = new SimplePool();

const CACHE_KEY_RALLIES = 'nostr_stamprally_cached_rallies_v1';
const CACHE_KEY_STAMPS = 'nostr_stamprally_cached_stamps_v1';
const AUTO_REFRESH_INTERVAL_SEC = 3 * 24 * 60 * 60; // 3日以上経過で自動延命

interface Spot {
  id: string;
  name: string;
  lat: number;
  lng: number;
  description: string;
}

interface Rally {
  id: string;
  title: string;
  description: string;
  spots: Spot[];
  pubkey?: string;
  eventId?: string;
  createdAt?: number;
}

interface Profile {
  name?: string;
  display_name?: string;
  picture?: string;
}

function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

// 全域 Leaflet マップ コンポーネント
function OverviewMap({ spots, userLocation }: { spots: Spot[]; userLocation: { lat: number; lng: number } | null }) {
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);

  useEffect(() => {
    if (!mapContainerRef.current) return;

    if (mapInstanceRef.current) {
      mapInstanceRef.current.remove();
      mapInstanceRef.current = null;
    }

    const defaultLat = spots.length > 0 ? spots[0].lat : 35.681236;
    const defaultLng = spots.length > 0 ? spots[0].lng : 139.767125;

    const map = L.map(mapContainerRef.current).setView([defaultLat, defaultLng], 13);
    mapInstanceRef.current = map;

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors'
    }).addTo(map);

    const bounds = L.latLngBounds([]);

    spots.forEach((spot, idx) => {
      const marker = L.marker([spot.lat, spot.lng]).addTo(map);
      marker.bindPopup(`<b>#${idx + 1} ${spot.name}</b><br/>${spot.description}`);
      bounds.extend([spot.lat, spot.lng]);
    });

    if (userLocation) {
      const userIcon = L.divIcon({
        className: 'user-location-marker',
        html: '<div style="background-color:#1976d2; width:16px; height:16px; border-radius:50%; border:3px solid white; box-shadow:0 0 8px rgba(0,0,0,0.4);"></div>',
        iconSize: [22, 22],
        iconAnchor: [11, 11]
      });
      L.marker([userLocation.lat, userLocation.lng], { icon: userIcon }).addTo(map).bindPopup('📍 現在地');
      bounds.extend([userLocation.lat, userLocation.lng]);
    }

    if (spots.length > 0) {
      map.fitBounds(bounds, { padding: [40, 40] });
    }

    return () => {
      if (mapInstanceRef.current) {
        mapInstanceRef.current.remove();
        mapInstanceRef.current = null;
      }
    };
  }, [spots, userLocation]);

  return (
    <div style={{ borderRadius: '12px', overflow: 'hidden', border: '1px solid #e0e0e0', boxShadow: '0px 2px 4px rgba(0,0,0,0.05)', marginBottom: '20px' }}>
      <div ref={mapContainerRef} style={{ width: '100%', height: '220px' }} />
    </div>
  );
}

export default function App() {
  const [sk, setSk] = useState<Uint8Array | null>(null);
  const [pk, setPk] = useState<string>('');
  const [isNip07, setIsNip07] = useState<boolean>(false);
  const [userLocation, setUserLocation] = useState<{ lat: number; lng: number } | null>(null);
  
  // ローカルストレージから初期スタンプ復元
  const [allStamps, setAllStamps] = useState<Record<string, string[]>>(() => {
    try {
      const saved = localStorage.getItem(CACHE_KEY_STAMPS);
      return saved ? JSON.parse(saved) : {};
    } catch {
      return {};
    }
  });

  const [isSending, setIsSending] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<'list' | 'mypage' | 'rallies' | 'create'>('rallies');

  // ローカルストレージから初期ラリー一覧復元
  const [rallyList, setRallyList] = useState<Rally[]>(() => {
    try {
      const saved = localStorage.getItem(CACHE_KEY_RALLIES);
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  const [currentRally, setCurrentRally] = useState<Rally | null>(() => {
    try {
      const saved = localStorage.getItem(CACHE_KEY_RALLIES);
      const list: Rally[] = saved ? JSON.parse(saved) : [];
      return list.length > 0 ? list[0] : null;
    } catch {
      return null;
    }
  });

  const [isLoadingRallies, setIsLoadingRallies] = useState<boolean>(false);
  const [relayAliveIds, setRelayAliveIds] = useState<Set<string>>(new Set());
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});

  const [editingRallyId, setEditingRallyId] = useState<string | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [formSpots, setFormSpots] = useState<{ name: string; lat: string; lng: string; description: string }[]>([
    { name: '', lat: '', lng: '', description: '' }
  ]);

  const [shareModalData, setShareModalData] = useState<{ title: string; text: string; url: string } | null>(null);
  const autoRefreshedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!document.getElementById('confetti-script')) {
      const script = document.createElement('script');
      script.id = 'confetti-script';
      script.src = 'https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js';
      document.head.appendChild(script);
    }
  }, []);

  const tryNip07Login = async (): Promise<boolean> => {
    if (typeof window !== 'undefined' && window.nostr) {
      try {
        const nip07Pk = await window.nostr.getPublicKey();
        setPk(nip07Pk);
        setIsNip07(true);
        return true;
      } catch (e) {
        console.log('NIP-07 ログインキャンセル');
      }
    }
    return false;
  };

  useEffect(() => {
    let timerId: any;

    const initAuth = async () => {
      const success = await tryNip07Login();
      if (success) return;

      timerId = setTimeout(async () => {
        const retrySuccess = await tryNip07Login();
        if (retrySuccess) return;

        let secretHex = localStorage.getItem('nostr_sk');
        let secretKey: Uint8Array;

        if (!secretHex) {
          secretKey = generateSecretKey();
          localStorage.setItem('nostr_sk', bytesToHex(secretKey));
        } else {
          const match = secretHex.match(/.{1,2}/g);
          secretKey = new Uint8Array(match ? match.map(byte => parseInt(byte, 16)) : []);
        }

        setSk(secretKey);
        setPk(getPublicKey(secretKey));
        setIsNip07(false);
      }, 1000);
    };

    initAuth();
    return () => clearTimeout(timerId);
  }, []);

  const getUrlRallyId = () => {
    const params = new URLSearchParams(window.location.search);
    return params.get('rally');
  };

  // イベント署名ヘルパー
  const signEventWithAuth = async (eventTemplate: EventTemplate) => {
    if (isNip07 && window.nostr) {
      return await window.nostr.signEvent(eventTemplate);
    } else if (sk) {
      return finalizeEvent(eventTemplate, sk);
    }
    throw new Error('署名キーが見つかりません');
  };

  // 自分のラリーの自動延命（再ブロードキャスト）処理
  const autoRefreshMyOldRallies = async (rallies: Rally[], currentPk: string) => {
    if (!currentPk) return;
    const now = Math.floor(Date.now() / 1000);

    for (const rally of rallies) {
      if (rally.pubkey !== currentPk) continue;
      if (autoRefreshedRef.current.has(rally.id)) continue;

      const age = now - (rally.createdAt || 0);
      if (age >= AUTO_REFRESH_INTERVAL_SEC) {
        autoRefreshedRef.current.add(rally.id);
        try {
          const cleanRally: Rally = {
            id: rally.id,
            title: rally.title,
            description: rally.description,
            spots: rally.spots
          };
          const eventTemplate: EventTemplate = {
            kind: 30078,
            created_at: now,
            tags: [
              ['d', `stamp_rally_def:${rally.id}`],
              ['type', 'rally_definition']
            ],
            content: JSON.stringify(cleanRally),
          };
          const signedEvent = await signEventWithAuth(eventTemplate);
          await Promise.any(pool.publish(RELAYS, signedEvent));
          console.log(`🔄 ラリー「${rally.title}」を自動延命しました`);
        } catch (err) {
          console.log(`自動延命スキップ (${rally.title}):`, err);
        }
      }
    }
  };

  const fetchAllRallies = async () => {
    // キャッシュがあれば先に表示し、リレー応答を待たせない
    try {
      const savedCache = localStorage.getItem(CACHE_KEY_RALLIES);
      if (savedCache) {
        const cached = JSON.parse(savedCache);
        if (Array.isArray(cached) && cached.length > 0) setRallyList(cached);
      }
    } catch {}
    setIsLoadingRallies(true);
    try {
      // タイムアウトを7秒に延長して取りこぼしを防止
      const events = await new Promise<any[]>((resolve) => {
        const fetched: any[] = [];
        const sub = pool.subscribeMany(
          RELAYS,
          { kinds: [30078] },
          {
            onevent(event) { fetched.push(event); },
            oneose() { sub.close(); resolve(fetched); }
          }
        );
        setTimeout(() => { sub.close(); resolve(fetched); }, 7000);
      });

      // リレーから取得できたラリーをIDごとに最新タイムスタンプで整理
      const rallyMap = new Map<string, Rally>();
      const aliveIds = new Set<string>();
      const pubkeysToFetch: string[] = [];

      const seenEventIds = new Set<string>();
      events.forEach(ev => {
        if (seenEventIds.has(ev.id)) return; // 複数リレーからの重複は展開前に捨てる
        seenEventIds.add(ev.id);
        try {
          const dTag = ev.tags.find((t: string[]) => t[0] === 'd');
          const isRallyDef = (dTag && dTag[1]?.startsWith('stamp_rally_def')) || ev.content.includes('"spots"');
          
          if (isRallyDef) {
            const rallyData = JSON.parse(ev.content);
            if (rallyData && rallyData.id && rallyData.title && rallyData.spots) {
              aliveIds.add(rallyData.id);
              const existing = rallyMap.get(rallyData.id);
              if (!existing || ev.created_at > (existing.createdAt || 0)) {
                rallyMap.set(rallyData.id, {
                  ...rallyData,
                  pubkey: ev.pubkey,
                  eventId: ev.id,
                  createdAt: ev.created_at
                });
              }
              if (ev.pubkey) pubkeysToFetch.push(ev.pubkey);
            }
          }
        } catch (err) {
          console.error('ラリー解析スキップ:', err);
        }
      });

      setRelayAliveIds(aliveIds);

      // ローカルストレージのキャッシュとマージ（リレーから消えたデータも保護）
      let cachedRallies: Rally[] = [];
      try {
        const saved = localStorage.getItem(CACHE_KEY_RALLIES);
        if (saved) cachedRallies = JSON.parse(saved);
      } catch {}

      cachedRallies.forEach(cached => {
        if (!rallyMap.has(cached.id)) {
          rallyMap.set(cached.id, cached);
          if (cached.pubkey) pubkeysToFetch.push(cached.pubkey);
        }
      });

      const mergedRallies = Array.from(rallyMap.values()).sort(
        (a, b) => (b.createdAt || 0) - (a.createdAt || 0)
      );

      setRallyList(mergedRallies);
      try {
        localStorage.setItem(CACHE_KEY_RALLIES, JSON.stringify(mergedRallies));
      } catch {}

      const urlRallyId = getUrlRallyId();
      if (urlRallyId) {
        const matchedRally = mergedRallies.find(r => r.id === urlRallyId);
        if (matchedRally) {
          setCurrentRally(matchedRally);
          setActiveTab('list');
        } else if (mergedRallies.length > 0 && !currentRally) {
          setCurrentRally(mergedRallies[0]);
        }
      } else if (mergedRallies.length > 0 && !currentRally) {
        setCurrentRally(mergedRallies[0]);
      }

      if (pubkeysToFetch.length > 0) {
        fetchProfiles(Array.from(new Set(pubkeysToFetch)));
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsLoadingRallies(false);
    }
  };

  const fetchProfiles = async (pubkeys: string[]) => {
    try {
      const events = await new Promise<any[]>((resolve) => {
        const fetched: any[] = [];
        const sub = pool.subscribeMany(
          RELAYS,
          { kinds: [0], authors: pubkeys },
          {
            onevent(event) { fetched.push(event); },
            oneose() { sub.close(); resolve(fetched); }
          }
        );
        setTimeout(() => { sub.close(); resolve(fetched); }, 4000);
      });

      const newProfiles: Record<string, Profile> = {};
      const latestByPubkey = new Map<string, any>();
      events.forEach(ev => {
        const cur = latestByPubkey.get(ev.pubkey);
        if (!cur || ev.created_at > cur.created_at) latestByPubkey.set(ev.pubkey, ev);
      });
      latestByPubkey.forEach(ev => {
        try {
          newProfiles[ev.pubkey] = JSON.parse(ev.content);
        } catch (e) {}
      });

      setProfiles(prev => ({ ...prev, ...newProfiles }));
    } catch (e) {
      console.error('プロフィール取得エラー:', e);
    }
  };

  useEffect(() => {
    fetchAllRallies();
  }, []);

  // ログイン完了後、自分の古いラリーがあれば自動延命チェック
  useEffect(() => {
    if (pk && rallyList.length > 0) {
      autoRefreshMyOldRallies(rallyList, pk);
    }
  }, [pk, rallyList]);

  useEffect(() => {
    if (!pk) return;

    const fetchAllMyStamps = async () => {
      try {
          const events = await new Promise<any[]>((resolve) => {
          const fetched: any[] = [];
          const sub = pool.subscribeMany(
            RELAYS,
            { kinds: [30078], authors: [pk] },
            {
              onevent(event) { fetched.push(event); },
              oneose() { sub.close(); resolve(fetched); }
            }
          );
          setTimeout(() => { sub.close(); resolve(fetched); }, 4000);
        });

        const stampMap: Record<string, string[]> = { ...allStamps };

        events.forEach(ev => {
          const rTag = ev.tags.find((t: string[]) => t[0] === 'r');
          const spotTag = ev.tags.find((t: string[]) => t[0] === 'spot');

          if (rTag && rTag[1] && spotTag && spotTag[1]) {
            const rallyId = rTag[1];
            const spotId = spotTag[1];
            if (!stampMap[rallyId]) stampMap[rallyId] = [];
            stampMap[rallyId].push(spotId);
          }
        });

        Object.keys(stampMap).forEach(rId => {
          stampMap[rId] = Array.from(new Set(stampMap[rId]));
        });

        setAllStamps(stampMap);
        try {
          localStorage.setItem(CACHE_KEY_STAMPS, JSON.stringify(stampMap));
        } catch {}
      } catch (e) {
        console.error('スタンプ復元エラー:', e);
      }
    };

    fetchAllMyStamps();
  }, [pk]);

  useEffect(() => {
    if (!navigator.geolocation) return;

    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        setUserLocation({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
        });
      },
      (err) => console.error(err.message),
      { enableHighAccuracy: true }
    );

    return () => navigator.geolocation.clearWatch(watchId);
  }, []);

  const handleCheckIn = async (spot: Spot) => {
    if (!pk || !currentRally) return;

    setIsSending(true);

    try {
      const eventTemplate: EventTemplate = {
        kind: 30078,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['d', `stamp_rally:${currentRally.id}:${spot.id}`],
          ['r', currentRally.id],
          ['spot', spot.id]
        ],
        content: JSON.stringify({ rallyId: currentRally.id, spotId: spot.id, timestamp: Date.now() }),
      };

      const signedEvent = await signEventWithAuth(eventTemplate);

      await Promise.any(pool.publish(RELAYS, signedEvent));

      setAllStamps((prev) => {
        const currentList = prev[currentRally.id] || [];
        const updated = {
          ...prev,
          [currentRally.id]: Array.from(new Set([...currentList, spot.id]))
        };
        try {
          localStorage.setItem(CACHE_KEY_STAMPS, JSON.stringify(updated));
        } catch {}
        return updated;
      });

      if (typeof window.confetti === 'function') {
        window.confetti({
          particleCount: 100,
          spread: 70,
          origin: { y: 0.6 }
        });
      }
    } catch (e: any) {
      console.error(e);
      alert(`チェックインに失敗しました: ${e?.message || '通信エラー'}`);
    } finally {
      setIsSending(false);
    }
  };

  const handleAddFormSpot = () => {
    setFormSpots([...formSpots, { name: '', lat: '', lng: '', description: '' }]);
  };

  const handleFillCurrentLocation = (index: number) => {
    if (!userLocation) {
      alert('現在地が取得できていません');
      return;
    }
    const updated = [...formSpots];
    updated[index].lat = userLocation.lat.toString();
    updated[index].lng = userLocation.lng.toString();
    setFormSpots(updated);
  };

  // キャッシュにある自分のラリーをリレーへ再送信（復活）
  const handleRebroadcastRally = async (rally: Rally) => {
    if (!pk) return;
    setIsSending(true);
    try {
      const now = Math.floor(Date.now() / 1000);
      const cleanRally: Rally = {
        id: rally.id,
        title: rally.title,
        description: rally.description,
        spots: rally.spots
      };
      const eventTemplate: EventTemplate = {
        kind: 30078,
        created_at: now,
        tags: [
          ['d', `stamp_rally_def:${rally.id}`],
          ['type', 'rally_definition']
        ],
        content: JSON.stringify(cleanRally),
      };
      const signedEvent = await signEventWithAuth(eventTemplate);
      await Promise.any(pool.publish(RELAYS, signedEvent));

      setRelayAliveIds(prev => new Set(prev).add(rally.id));
      alert(`「${rally.title}」をNostrリレーへ再送信しました！`);
    } catch (err: any) {
      alert(`再送信に失敗しました: ${err?.message || '通信エラー'}`);
    } finally {
      setIsSending(false);
    }
  };

  const handleSaveRally = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pk) return;

    if (!newTitle.trim()) {
      alert('ラリーのタイトルを入力してください');
      return;
    }

    setIsSending(true);

    try {
      const now = Math.floor(Date.now() / 1000);
      const rallyId = editingRallyId || `rally_${Date.now()}`;
      const formattedSpots: Spot[] = formSpots.map((s, idx) => ({
        id: `spot_${idx + 1}`,
        name: s.name || `スポット ${idx + 1}`,
        lat: parseFloat(s.lat) || 0,
        lng: parseFloat(s.lng) || 0,
        description: s.description || ''
      }));

      const newRallyData: Rally = {
        id: rallyId,
        title: newTitle,
        description: newDescription,
        spots: formattedSpots
      };

      const eventTemplate: EventTemplate = {
        kind: 30078,
        created_at: now,
        tags: [
          ['d', `stamp_rally_def:${rallyId}`],
          ['type', 'rally_definition']
        ],
        content: JSON.stringify(newRallyData),
      };

      const signedEvent = await signEventWithAuth(eventTemplate);

      await Promise.any(pool.publish(RELAYS, signedEvent));

      const savedRallyWithMeta: Rally = {
        ...newRallyData,
        pubkey: pk,
        eventId: signedEvent.id,
        createdAt: now
      };

      setRallyList(prev => {
        const filtered = prev.filter(r => r.id !== rallyId);
        const updated = [savedRallyWithMeta, ...filtered];
        try {
          localStorage.setItem(CACHE_KEY_RALLIES, JSON.stringify(updated));
        } catch {}
        return updated;
      });
      
      setRelayAliveIds(prev => new Set(prev).add(rallyId));
      setCurrentRally(savedRallyWithMeta);
      setActiveTab('list');
      
      setEditingRallyId(null);
      setNewTitle('');
      setNewDescription('');
      setFormSpots([{ name: '', lat: '', lng: '', description: '' }]);
    } catch (err: any) {
      console.error(err);
      alert(`保存に失敗しました: ${err?.message || '通信エラー'}`);
    } finally {
      setIsSending(false);
    }
  };

  const handleDeleteRally = async (rally: Rally) => {
    if (!confirm(`ラリー「${rally.title}」を本当に削除しますか？`)) return;

    setIsSending(true);

    try {
      const eventTemplate: EventTemplate = {
        kind: 5,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['a', `30078:${pk}:stamp_rally_def:${rally.id}`]
        ],
        content: 'ラリー定義の削除',
      };

      if (rally.eventId) {
        eventTemplate.tags.push(['e', rally.eventId]);
      }

      const signedEvent = await signEventWithAuth(eventTemplate);

      await Promise.any(pool.publish(RELAYS, signedEvent));

      setRallyList(prev => {
        const updated = prev.filter(r => r.id !== rally.id);
        try {
          localStorage.setItem(CACHE_KEY_RALLIES, JSON.stringify(updated));
        } catch {}
        return updated;
      });
      if (currentRally?.id === rally.id) {
        setCurrentRally(null);
      }
    } catch (err: any) {
      console.error(err);
      alert(`削除に失敗しました: ${err?.message || '通信エラー'}`);
    } finally {
      setIsSending(false);
    }
  };

  const startEditRally = (rally: Rally) => {
    setEditingRallyId(rally.id);
    setNewTitle(rally.title);
    setNewDescription(rally.description);
    setFormSpots(rally.spots.map(s => ({
      name: s.name,
      lat: s.lat.toString(),
      lng: s.lng.toString(),
      description: s.description
    })));
    setActiveTab('create');
  };

  const openShareModal = (title: string, text: string, url: string) => {
    setShareModalData({ title, text, url });
  };

  const shareRally = (rally: Rally) => {
    const baseUrl = window.location.origin + window.location.pathname;
    const targetUrl = `${baseUrl}?rally=${rally.id}`;
    const text = `📍 Nostrスタンプラリー「${rally.title}」に挑戦中！\n#Nostr #スタンプラリー`;
    openShareModal(`「${rally.title}」を共有`, text, targetUrl);
  };

  const shareComplete = (rally: Rally) => {
    const baseUrl = window.location.origin + window.location.pathname;
    const targetUrl = `${baseUrl}?rally=${rally.id}`;
    const text = `🏆 Nostrスタンプラリー「${rally.title}」を全コンプリートしました！🏅✨\n#Nostr #スタンプラリー`;
    openShareModal(`コンプリート達成を共有`, text, targetUrl);
  };

  const currentStamps = currentRally ? (allStamps[currentRally.id] || []) : [];
  const currentStampedSpots = currentRally ? currentRally.spots.filter(spot => currentStamps.includes(spot.id)) : [];
  const isCurrentCompleted = currentRally && currentRally.spots.length > 0 && currentStamps.length === currentRally.spots.length;

  const joinedRallies = rallyList.filter(r => (allStamps[r.id] || []).length > 0);

  return (
    <div style={{
      maxWidth: '480px',
      margin: '0 auto',
      minHeight: '100vh',
      backgroundColor: '#f5f5f5',
      fontFamily: '"Roboto", "Helvetica", "Arial", sans-serif',
      boxShadow: '0px 2px 8px rgba(0,0,0,0.1)'
    }}>
      {/* MUI AppBar 風ヘッダー */}
      <header style={{
        backgroundColor: '#1976d2',
        color: '#ffffff',
        padding: '16px 20px',
        boxShadow: '0px 2px 4px rgba(0,0,0,0.2)',
        marginBottom: '16px'
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h1 style={{ margin: 0, fontSize: '20px', fontWeight: 500, letterSpacing: '-0.02em', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span>📍</span> Nostr StampRally
          </h1>
          <span style={{
            fontSize: '11px',
            backgroundColor: 'rgba(255, 255, 255, 0.2)',
            color: '#ffffff',
            padding: '3px 10px',
            borderRadius: '12px',
            fontWeight: 500
          }}>
            {isNip07 ? '🔑 NIP-07' : '👤 Guest'}
          </span>
        </div>
        <p style={{ margin: '6px 0 0 0', fontSize: '11px', opacity: 0.8, wordBreak: 'break-all' }}>
          Pubkey: {pk.slice(0, 10)}...{pk.slice(-6)}
        </p>
      </header>

      <div style={{ padding: '0 16px 32px 16px' }}>
        {/* MUI Tabs 風ナビゲーション */}
        <nav style={{
          display: 'flex',
          backgroundColor: '#ffffff',
          borderRadius: '8px',
          boxShadow: '0px 1px 3px rgba(0,0,0,0.12)',
          marginBottom: '16px',
          overflow: 'hidden'
        }}>
          {[
            { id: 'list', label: '📍 スポット' },
            { id: 'rallies', label: '🧭 探す' },
            { id: 'mypage', label: `🏆 履歴 (${joinedRallies.length})` },
            { id: 'create', label: '➕ 作成' },
          ].map(tab => (
            <button
              key={tab.id}
              onClick={() => {
                if (tab.id === 'create') {
                  setEditingRallyId(null);
                  setNewTitle('');
                  setNewDescription('');
                  setFormSpots([{ name: '', lat: '', lng: '', description: '' }]);
                }
                setActiveTab(tab.id as any);
              }}
              style={{
                flex: 1,
                padding: '12px 0',
                fontSize: '12px',
                border: 'none',
                borderBottom: activeTab === tab.id ? '3px solid #1976d2' : '3px solid transparent',
                backgroundColor: 'transparent',
                color: activeTab === tab.id ? '#1976d2' : 'rgba(0, 0, 0, 0.6)',
                fontWeight: activeTab === tab.id ? 700 : 500,
                cursor: 'pointer',
                transition: 'all 0.2s'
              }}
            >
              {tab.label}
            </button>
          ))}
        </nav>

        {/* --- タブ1: スポット一覧 画面 --- */}
        {activeTab === 'list' && (
          <div>
            {currentRally ? (
              <>
                {isCurrentCompleted && (
                  <div style={{
                    backgroundColor: '#e8f5e9',
                    border: '1px solid #a5d6a7',
                    color: '#2e7d32',
                    padding: '16px',
                    borderRadius: '8px',
                    textAlign: 'center',
                    marginBottom: '16px',
                    boxShadow: '0px 2px 4px rgba(0,0,0,0.05)'
                  }}>
                    <div style={{ fontSize: '32px', marginBottom: '4px' }}>🏅✨</div>
                    <h3 style={{ margin: '0 0 4px 0', fontSize: '16px', fontWeight: 700 }}>『{currentRally.title}』全制覇！</h3>
                    <p style={{ fontSize: '12px', margin: '0 0 12px 0' }}>すべてのスタンプを獲得しました！</p>
                    <button
                      onClick={() => shareComplete(currentRally)}
                      style={{
                        padding: '8px 16px',
                        backgroundColor: '#2e7d32',
                        color: '#ffffff',
                        border: 'none',
                        borderRadius: '4px',
                        fontWeight: 700,
                        fontSize: '12px',
                        cursor: 'pointer',
                        boxShadow: '0px 2px 4px rgba(0,0,0,0.2)'
                      }}
                    >
                      🎉 達成記念投稿をする
                    </button>
                  </div>
                )}

                <div style={{ backgroundColor: '#ffffff', padding: '16px', borderRadius: '8px', boxShadow: '0px 1px 3px rgba(0,0,0,0.12)', marginBottom: '16px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                    <span style={{ fontSize: '11px', backgroundColor: '#e3f2fd', color: '#1976d2', padding: '2px 8px', borderRadius: '4px', fontWeight: 700 }}>
                      PLAYING RALLY
                    </span>
                    <button
                      onClick={() => shareRally(currentRally)}
                      style={{
                        padding: '6px 12px', fontSize: '11px', backgroundColor: '#9c27b0', color: '#fff',
                        border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 700, boxShadow: '0px 1px 3px rgba(0,0,0,0.2)'
                      }}
                    >
                      📢 共有
                    </button>
                  </div>
                  <h2 style={{ margin: '0 0 6px 0', fontSize: '18px', color: 'rgba(0, 0, 0, 0.87)' }}>{currentRally.title}</h2>
                  <p style={{ margin: 0, fontSize: '13px', color: 'rgba(0, 0, 0, 0.6)', lineHeight: '1.4' }}>{currentRally.description}</p>
                </div>

                <OverviewMap spots={currentRally.spots} userLocation={userLocation} />

                <h3 style={{ fontSize: '14px', color: 'rgba(0, 0, 0, 0.87)', marginBottom: '12px', fontWeight: 700 }}>
                  スポット一覧 ({currentStampedSpots.length}/{currentRally.spots.length})
                </h3>

                {currentRally.spots.map((spot, idx) => {
                  const distance = userLocation
                    ? calculateDistance(userLocation.lat, userLocation.lng, spot.lat, spot.lng)
                    : null;

                  const isNearby = distance !== null && distance <= 50;
                  const isStamped = currentStamps.includes(spot.id);

                  return (
                    <div key={spot.id} style={{
                      backgroundColor: isStamped ? '#f1f8e9' : '#ffffff',
                      border: isStamped ? '1px solid #c5e1a5' : '1px solid #e0e0e0',
                      borderRadius: '8px',
                      padding: '16px',
                      marginBottom: '12px',
                      boxShadow: '0px 1px 3px rgba(0,0,0,0.1)'
                    }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                        <h4 style={{ margin: '0 0 6px 0', fontSize: '15px', color: 'rgba(0, 0, 0, 0.87)' }}>
                          {isStamped ? '✅ ' : `${idx + 1}. `}{spot.name}
                        </h4>
                        {isStamped && (
                          <span style={{ fontSize: '10px', backgroundColor: '#4caf50', color: '#fff', padding: '2px 6px', borderRadius: '4px', fontWeight: 700 }}>
                            獲得済み
                          </span>
                        )}
                      </div>
                      
                      <p style={{ fontSize: '12px', color: 'rgba(0, 0, 0, 0.6)', margin: '0 0 10px 0' }}>{spot.description}</p>
                      
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', fontSize: '12px' }}>
                        <span style={{ color: 'rgba(0, 0, 0, 0.6)' }}>
                          {distance !== null ? `📍 距離: 約 ${Math.round(distance)} m` : '📍 位置取得中...'}
                        </span>
                        <a
                          href={`https://www.google.com/maps/search/?api=1&query=${spot.lat},${spot.lng}`}
                          target="_blank"
                          rel="noreferrer"
                          style={{ color: '#1976d2', textDecoration: 'none', fontWeight: 700, fontSize: '11px' }}
                        >
                          Google Maps ↗
                        </a>
                      </div>

                      <button
                        disabled={!isNearby || isStamped || isSending}
                        onClick={() => handleCheckIn(spot)}
                        style={{
                          width: '100%',
                          padding: '10px',
                          backgroundColor: isStamped ? '#bdbdbd' : isNearby ? '#1976d2' : '#e0e0e0',
                          color: isStamped ? '#ffffff' : isNearby ? '#ffffff' : 'rgba(0, 0, 0, 0.38)',
                          border: 'none',
                          borderRadius: '4px',
                          fontSize: '13px',
                          fontWeight: 700,
                          cursor: isNearby && !isStamped && !isSending ? 'pointer' : 'not-allowed',
                          boxShadow: isNearby && !isStamped ? '0px 2px 4px rgba(0,0,0,0.2)' : 'none'
                        }}
                      >
                        {isSending ? '送信中...' : isStamped ? '獲得済み' : isNearby ? '✨ チェックインしてスタンプGET！' : '50m以内に近づいてください'}
                      </button>
                    </div>
                  );
                })}
              </>
            ) : (
              <div style={{ textAlign: 'center', padding: '40px 0' }}>
                <p style={{ color: 'rgba(0, 0, 0, 0.6)', fontSize: '14px' }}>ラリーが選択されていません</p>
                <button
                  onClick={() => setActiveTab('rallies')}
                  style={{ padding: '8px 16px', backgroundColor: '#1976d2', color: '#fff', border: 'none', borderRadius: '4px', fontWeight: 700, cursor: 'pointer' }}
                >
                  🧭 ラリーを探す
                </button>
              </div>
            )}
          </div>
        )}

        {/* --- タブ2: ラリーを探す 画面 --- */}
        {activeTab === 'rallies' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <h2 style={{ margin: 0, fontSize: '18px', color: 'rgba(0, 0, 0, 0.87)', fontWeight: 700 }}>
                  🧭 ラリーを探す
                </h2>
                <div style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  height: '22px',
                  padding: '0 8px',
                  borderRadius: '11px',
                  backgroundColor: '#1976d2',
                  color: '#ffffff',
                  fontSize: '11px',
                  fontWeight: 700,
                  boxShadow: '0px 1px 3px rgba(0,0,0,0.2)'
                }}>
                  {isLoadingRallies ? '...' : `${relayAliveIds.size}/${rallyList.length}`}
                </div>
              </div>

              <button
                onClick={fetchAllRallies}
                disabled={isLoadingRallies}
                style={{ padding: '6px 10px', fontSize: '11px', borderRadius: '4px', border: '1px solid #bdbdbd', backgroundColor: '#ffffff', cursor: 'pointer', fontWeight: 500 }}
              >
                {isLoadingRallies ? '更新中...' : '🔄 最新表示'}
              </button>
            </div>

            {rallyList.length === 0 && !isLoadingRallies && (
              <div style={{ backgroundColor: '#ffffff', padding: '24px', borderRadius: '8px', textAlign: 'center', color: 'rgba(0, 0, 0, 0.6)', fontSize: '13px' }}>
                ラリーが見つかりませんでした。「➕ 作成」から新しいラリーを作成できます。
              </div>
            )}

            {rallyList.map((rally) => {
              const isCurrent = currentRally?.id === rally.id;
              const isMine = rally.pubkey === pk;
              const isCachedOnly = !isLoadingRallies && !relayAliveIds.has(rally.id);
              const authorProfile = rally.pubkey ? profiles[rally.pubkey] : null;

              return (
                <div key={rally.id} style={{
                  backgroundColor: isCurrent ? '#e3f2fd' : '#ffffff',
                  border: isCurrent ? '1px solid #64b5f6' : '1px solid #e0e0e0',
                  borderRadius: '8px',
                  padding: '16px',
                  marginBottom: '12px',
                  boxShadow: '0px 1px 3px rgba(0,0,0,0.1)'
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '6px', gap: '6px' }}>
                    <h3 style={{ margin: 0, fontSize: '16px', color: 'rgba(0, 0, 0, 0.87)' }}>{rally.title}</h3>
                    <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
                      {isCachedOnly && (
                        <span style={{ fontSize: '10px', backgroundColor: '#fff3e0', color: '#e65100', border: '1px solid #ffb74d', padding: '2px 6px', borderRadius: '4px', fontWeight: 700 }}>
                          端末保存のみ
                        </span>
                      )}
                      {isCurrent && (
                        <span style={{ fontSize: '10px', backgroundColor: '#1976d2', color: '#fff', padding: '2px 6px', borderRadius: '4px', fontWeight: 700 }}>
                          選択中
                        </span>
                      )}
                    </div>
                  </div>

                  <p style={{ fontSize: '13px', color: 'rgba(0, 0, 0, 0.6)', margin: '0 0 10px 0', lineHeight: '1.4' }}>{rally.description}</p>

                  {rally.pubkey && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '10px', background: '#f5f5f5', padding: '4px 8px', borderRadius: '4px' }}>
                      {authorProfile?.picture ? (
                        <img src={authorProfile.picture} alt="avatar" style={{ width: '20px', height: '20px', borderRadius: '50%', objectFit: 'cover' }} />
                      ) : (
                        <span style={{ fontSize: '13px' }}>👤</span>
                      )}
                      <span style={{ fontSize: '11px', fontWeight: 500, color: 'rgba(0, 0, 0, 0.87)' }}>
                        {authorProfile?.display_name || authorProfile?.name || `${rally.pubkey.slice(0, 8)}...`}
                        {isMine && <span style={{ marginLeft: '4px', color: '#388e3c', fontSize: '10px' }}>(あなた)</span>}
                      </span>
                    </div>
                  )}

                  <p style={{ fontSize: '11px', color: 'rgba(0, 0, 0, 0.54)', margin: '0 0 10px 0' }}>
                    全 <strong>{rally.spots.length}</strong> スポット
                  </p>

                  <div style={{ display: 'flex', gap: '8px', marginBottom: isMine ? '8px' : '0' }}>
                    <button
                      disabled={isCurrent}
                      onClick={() => {
                        setCurrentRally(rally);
                        setActiveTab('list');
                      }}
                      style={{
                        flex: 2,
                        padding: '8px',
                        backgroundColor: isCurrent ? '#bdbdbd' : '#1976d2',
                        color: '#fff',
                        border: 'none',
                        borderRadius: '4px',
                        fontWeight: 700,
                        fontSize: '12px',
                        cursor: isCurrent ? 'default' : 'pointer'
                      }}
                    >
                      {isCurrent ? '選択中' : 'このラリーをプレイ！'}
                    </button>
                    <button
                      onClick={() => shareRally(rally)}
                      style={{
                        flex: 1,
                        padding: '8px',
                        backgroundColor: '#9c27b0',
                        color: '#fff',
                        border: 'none',
                        borderRadius: '4px',
                        fontWeight: 700,
                        fontSize: '12px',
                        cursor: 'pointer'
                      }}
                    >
                      📢 共有
                    </button>
                  </div>

                  {isMine && (
                    <div style={{ display: 'flex', gap: '6px', borderTop: '1px solid #e0e0e0', paddingTop: '8px' }}>
                      {isCachedOnly && (
                        <button
                          disabled={isSending}
                          onClick={() => handleRebroadcastRally(rally)}
                          style={{ flex: 1.5, padding: '4px', backgroundColor: '#0288d1', color: '#fff', border: 'none', borderRadius: '4px', fontSize: '11px', cursor: 'pointer', fontWeight: 700 }}
                        >
                          🔄 リレーへ再送信
                        </button>
                      )}
                      <button
                        onClick={() => startEditRally(rally)}
                        style={{ flex: 1, padding: '4px', backgroundColor: '#ed6c02', color: '#fff', border: 'none', borderRadius: '4px', fontSize: '11px', cursor: 'pointer', fontWeight: 700 }}
                      >
                        ✏️ 編集
                      </button>
                      <button
                        onClick={() => handleDeleteRally(rally)}
                        style={{ flex: 1, padding: '4px', backgroundColor: '#d32f2f', color: '#fff', border: 'none', borderRadius: '4px', fontSize: '11px', cursor: 'pointer', fontWeight: 700 }}
                      >
                        🗑️ 削除
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* --- タブ3: マイページ 画面 --- */}
        {activeTab === 'mypage' && (
          <div>
            <h2 style={{ fontSize: '18px', color: 'rgba(0, 0, 0, 0.87)', marginBottom: '4px' }}>🏆 参加中ラリー履歴</h2>
            <p style={{ fontSize: '12px', color: 'rgba(0, 0, 0, 0.6)', marginBottom: '16px' }}>
              過去に1つ以上スタンプを獲得したラリーの一覧です。
            </p>

            {joinedRallies.length === 0 ? (
              <p style={{ color: 'rgba(0, 0, 0, 0.38)', fontStyle: 'italic', textAlign: 'center', padding: '30px 0' }}>
                まだスタンプを獲得していません。<br />「🧭 探す」からラリーを選んでみよう！
              </p>
            ) : (
              joinedRallies.map((rally) => {
                const myStamps = allStamps[rally.id] || [];
                const percent = Math.round((myStamps.length / rally.spots.length) * 100);
                const isComp = percent === 100;
                const isSelected = currentRally?.id === rally.id;

                return (
                  <div key={rally.id} style={{
                    backgroundColor: isComp ? '#f1f8e9' : '#ffffff',
                    border: isComp ? '1px solid #a5d6a7' : '1px solid #e0e0e0',
                    borderRadius: '8px',
                    padding: '16px',
                    marginBottom: '12px',
                    boxShadow: '0px 1px 3px rgba(0,0,0,0.1)'
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <h3 style={{ margin: 0, fontSize: '15px', color: 'rgba(0, 0, 0, 0.87)' }}>{rally.title}</h3>
                      {isComp && (
                        <span style={{ fontSize: '10px', backgroundColor: '#2e7d32', color: '#fff', padding: '2px 6px', borderRadius: '4px', fontWeight: 700 }}>
                          🏅 全制覇！
                        </span>
                      )}
                    </div>

                    <div style={{ width: '100%', backgroundColor: '#eee', height: '8px', borderRadius: '4px', overflow: 'hidden', marginBottom: '8px' }}>
                      <div style={{ width: `${percent}%`, backgroundColor: isComp ? '#2e7d32' : '#9c27b0', height: '100%', transition: 'width 0.3s' }}></div>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: 'rgba(0, 0, 0, 0.6)', marginBottom: '12px' }}>
                      <span>獲得数: <strong>{myStamps.length}</strong> / 全 {rally.spots.length} スポット</span>
                      <span style={{ fontWeight: 700, color: isComp ? '#2e7d32' : '#9c27b0' }}>{percent}%</span>
                    </div>

                    <button
                      onClick={() => {
                        setCurrentRally(rally);
                        setActiveTab('list');
                      }}
                      style={{
                        width: '100%',
                        padding: '8px',
                        backgroundColor: isSelected ? '#757575' : '#9c27b0',
                        color: '#fff',
                        border: 'none',
                        borderRadius: '4px',
                        fontWeight: 700,
                        fontSize: '12px',
                        cursor: 'pointer'
                      }}
                    >
                      {isSelected ? 'スポット一覧を表示中' : 'このラリーを表示する'}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* --- タブ4: ラリー作成・編集 画面 --- */}
        {activeTab === 'create' && (
          <div>
            <h2 style={{ fontSize: '18px', color: 'rgba(0, 0, 0, 0.87)', marginBottom: '16px' }}>
              {editingRallyId ? '✏️ ラリーを編集' : '➕ 新しいラリーを作成'}
            </h2>
            <form onSubmit={handleSaveRally}>
              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontWeight: 700, marginBottom: '6px', fontSize: '13px', color: 'rgba(0, 0, 0, 0.87)' }}>ラリーのタイトル *</label>
                <input
                  type="text"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="例: 渋谷カフェめぐりラリー"
                  style={{ width: '100%', padding: '10px', borderRadius: '4px', border: '1px solid #ccc', boxSizing: 'border-box', fontSize: '14px' }}
                  required
                />
              </div>

              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontWeight: 700, marginBottom: '6px', fontSize: '13px', color: 'rgba(0, 0, 0, 0.87)' }}>ラリーの説明</label>
                <textarea
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="例: 渋谷駅周辺のおすすめカフェ3箇所を巡るラリーです！"
                  style={{ width: '100%', padding: '10px', borderRadius: '4px', border: '1px solid #ccc', height: '60px', boxSizing: 'border-box', fontSize: '14px' }}
                />
              </div>

              <h3 style={{ fontSize: '14px', color: 'rgba(0, 0, 0, 0.87)', borderBottom: '1px solid #e0e0e0', paddingBottom: '6px', marginBottom: '12px' }}>
                チェックインポイント設定
              </h3>

              {formSpots.map((spot, index) => (
                <div key={index} style={{ border: '1px solid #ccc', borderRadius: '6px', padding: '12px', marginBottom: '12px', backgroundColor: '#ffffff' }}>
                  <h4 style={{ margin: '0 0 8px 0', fontSize: '13px', color: 'rgba(0, 0, 0, 0.87)' }}>スポット #{index + 1}</h4>
                  
                  <input
                    type="text"
                    placeholder="スポット名（例: カフェA）"
                    value={spot.name}
                    onChange={(e) => {
                      const updated = [...formSpots];
                      updated[index].name = e.target.value;
                      setFormSpots(updated);
                    }}
                    style={{ width: '100%', padding: '8px', marginBottom: '8px', borderRadius: '4px', border: '1px solid #ccc', boxSizing: 'border-box' }}
                    required
                  />

                  <div style={{ display: 'flex', gap: '6px', marginBottom: '8px' }}>
                    <input
                      type="number"
                      step="any"
                      placeholder="緯度 (lat)"
                      value={spot.lat}
                      onChange={(e) => {
                        const updated = [...formSpots];
                        updated[index].lat = e.target.value;
                        setFormSpots(updated);
                      }}
                      style={{ flex: 1, padding: '8px', borderRadius: '4px', border: '1px solid #ccc', boxSizing: 'border-box' }}
                      required
                    />
                    <input
                      type="number"
                      step="any"
                      placeholder="経度 (lng)"
                      value={spot.lng}
                      onChange={(e) => {
                        const updated = [...formSpots];
                        updated[index].lng = e.target.value;
                        setFormSpots(updated);
                      }}
                      style={{ flex: 1, padding: '8px', borderRadius: '4px', border: '1px solid #ccc', boxSizing: 'border-box' }}
                      required
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() => handleFillCurrentLocation(index)}
                    style={{
                      padding: '6px 10px', fontSize: '11px', backgroundColor: '#0284c7', color: '#fff',
                      border: 'none', borderRadius: '4px', marginBottom: '8px', cursor: 'pointer', fontWeight: 700
                    }}
                  >
                    📍 現在地を取得して緯度・経度にセット
                  </button>

                  <input
                    type="text"
                    placeholder="説明（例: 入口付近でチェックイン）"
                    value={spot.description}
                    onChange={(e) => {
                      const updated = [...formSpots];
                      updated[index].description = e.target.value;
                      setFormSpots(updated);
                    }}
                    style={{ width: '100%', padding: '8px', borderRadius: '4px', border: '1px solid #ccc', boxSizing: 'border-box' }}
                  />
                </div>
              ))}

              <button
                type="button"
                onClick={handleAddFormSpot}
                style={{
                  width: '100%', padding: '10px', backgroundColor: '#757575', color: '#fff',
                  border: 'none', borderRadius: '4px', marginBottom: '16px', cursor: 'pointer', fontSize: '13px', fontWeight: 700
                }}
              >
                ➕ スポットを追加する
              </button>

              <button
                type="submit"
                disabled={isSending}
                style={{
                  width: '100%', padding: '12px', backgroundColor: editingRallyId ? '#ed6c02' : '#2e7d32',
                  color: '#ffffff', border: 'none', borderRadius: '4px', fontSize: '14px', fontWeight: 700, cursor: 'pointer', boxShadow: '0px 2px 4px rgba(0,0,0,0.2)'
                }}
              >
                {isSending ? '送信中...' : editingRallyId ? '💾 変更を更新保存する (Nostr)' : '🚀 ラリーを公開する (Nostr)'}
              </button>
            </form>
          </div>
        )}
      </div>

      {/* --- SNS共有モーダル --- */}
      {shareModalData && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000
        }}>
          <div style={{ background: '#fff', padding: '24px', borderRadius: '8px', width: '85%', maxWidth: '380px', boxShadow: '0px 4px 20px rgba(0,0,0,0.2)' }}>
            <h3 style={{ margin: '0 0 8px 0', fontSize: '16px', color: 'rgba(0, 0, 0, 0.87)' }}>{shareModalData.title}</h3>
            <p style={{ fontSize: '12px', color: 'rgba(0, 0, 0, 0.6)', margin: '0 0 16px 0' }}>共有方法を選択してください</p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <button
                onClick={() => {
                  const fullText = `${shareModalData.text}\n${shareModalData.url}`;
                  const nostrUrl = `https://nostter.app/post?content=${encodeURIComponent(fullText)}`;
                  window.open(nostrUrl, '_blank');
                  setShareModalData(null);
                }}
                style={{
                  padding: '12px', backgroundColor: '#9c27b0', color: '#fff', border: 'none',
                  borderRadius: '4px', fontWeight: 700, cursor: 'pointer', fontSize: '13px'
                }}
              >
                💜 Nostr (nostter) で投稿を開く
              </button>

              <button
                onClick={() => {
                  const shareUrl = `https://twitter.com/intent/tweet?text=${encodeURIComponent(shareModalData.text)}&url=${encodeURIComponent(shareModalData.url)}`;
                  window.open(shareUrl, '_blank');
                  setShareModalData(null);
                }}
                style={{
                  padding: '12px', backgroundColor: '#1976d2', color: '#fff', border: 'none',
                  borderRadius: '4px', fontWeight: 700, cursor: 'pointer', fontSize: '13px'
                }}
              >
                🐦 X (Twitter) で投稿を開く
              </button>

              <button
                onClick={() => {
                  const fullText = `${shareModalData.text}\n${shareModalData.url}`;
                  navigator.clipboard.writeText(fullText);
                  alert('投稿文とURLをコピーしました！');
                  setShareModalData(null);
                }}
                style={{
                  padding: '12px', backgroundColor: '#616161', color: '#fff', border: 'none',
                  borderRadius: '4px', fontWeight: 700, cursor: 'pointer', fontSize: '13px'
                }}
              >
                📋 投稿文とURLをコピー
              </button>
            </div>

            <button
              onClick={() => setShareModalData(null)}
              style={{ width: '100%', marginTop: '14px', padding: '10px', backgroundColor: '#eeeeee', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '12px', color: 'rgba(0, 0, 0, 0.87)', fontWeight: 700 }}
            >
              閉じる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}