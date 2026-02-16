import { useEffect, useMemo, useRef, useState } from 'react'
import './index.css'

type Tab = 'discover' | 'watchlists' | 'stats' | 'settings'
type FeedMode = 'trending' | 'popular' | 'search' | 'filtered' | 'recommended'
type PersonRole = 'actor' | 'director'

type MovieSummary = {
  id: number
  title: string
  original_title?: string
  overview: string
  poster_path: string | null
  backdrop_path: string | null
  release_date?: string
  genre_ids?: number[]
  vote_average?: number
  runtime?: number
}

type MovieDetails = MovieSummary & {
  genres?: Array<{ id: number; name: string }>
  runtime?: number
  credits?: { cast: Array<{ id: number; name: string }>; crew: Array<{ id: number; name: string; job: string }> }
  videos?: { results: Array<{ key: string; site: string; type: string }> }
  similar?: { results: MovieSummary[] }
}

type ListEntry = {
  movie: MovieSummary
  addedAt: string
}

type CustomList = { id: string; name: string }
type RatingReview = { rating: number; review: string; updatedAt: string }
type Genre = { id: number; name: string }

type ImportPayload = {
  watchlists?: Record<string, ListEntry[]>
  customLists?: CustomList[]
  ratings?: Record<string, RatingReview>
  theme?: 'dark' | 'light'
}

const API_KEY = import.meta.env.VITE_TMDB_API_KEY as string | undefined
const API_BASE = 'https://api.themoviedb.org/3'
const IMG_BASE = 'https://image.tmdb.org/t/p/w500'
const BACKDROP_BASE = 'https://image.tmdb.org/t/p/original'
const DEFAULT_POSTER =
  'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?auto=format&fit=crop&w=600&q=80'
const CACHE_TTL = 1000 * 60 * 60 * 12
const STATIC_LISTS = [
  { id: 'watch-later', name: 'Watch Later' },
  { id: 'watching', name: 'Currently Watching' },
  { id: 'completed', name: 'Completed' },
]

const memCache = new Map<string, { ts: number; data: unknown }>()

function useLocalStorage<T>(key: string, defaultValue: T) {
  const [value, setValue] = useState<T>(() => {
    const raw = localStorage.getItem(key)
    if (!raw) return defaultValue
    try {
      return JSON.parse(raw) as T
    } catch {
      return defaultValue
    }
  })

  useEffect(() => {
    localStorage.setItem(key, JSON.stringify(value))
  }, [key, value])

  return [value, setValue] as const
}

function buildUrl(path: string, params: Record<string, string | number | undefined>) {
  const query = new URLSearchParams({ api_key: API_KEY ?? '' })
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== '') query.set(k, String(v))
  })
  return `${API_BASE}${path}?${query.toString()}`
}

function loadPersistedCache() {
  try {
    const raw = localStorage.getItem('ct_tmdb_cache_v1')
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, { ts: number; data: unknown }>
    Object.entries(parsed).forEach(([k, v]) => {
      if (Date.now() - v.ts < CACHE_TTL) memCache.set(k, v)
    })
  } catch {
    // Ignore invalid cache payloads.
  }
}

function persistCache() {
  const obj: Record<string, { ts: number; data: unknown }> = {}
  memCache.forEach((value, key) => {
    if (Date.now() - value.ts < CACHE_TTL) obj[key] = value
  })
  localStorage.setItem('ct_tmdb_cache_v1', JSON.stringify(obj))
}

async function tmdbFetch<T>(path: string, params: Record<string, string | number | undefined>) {
  const key = `${path}?${new URLSearchParams(params as Record<string, string>).toString()}`
  const cached = memCache.get(key)
  if (cached && Date.now() - cached.ts < CACHE_TTL) {
    return cached.data as T
  }

  const res = await fetch(buildUrl(path, params))
  if (!res.ok) {
    throw new Error(`TMDB request failed (${res.status})`)
  }
  const data = (await res.json()) as T
  memCache.set(key, { ts: Date.now(), data })
  persistCache()
  return data
}

function listLabel(listId: string, customLists: CustomList[]) {
  return STATIC_LISTS.find((l) => l.id === listId)?.name ?? customLists.find((l) => l.id === listId)?.name ?? 'Custom List'
}

function imageUrl(path: string | null, fallback = DEFAULT_POSTER) {
  return path ? `${IMG_BASE}${path}` : fallback
}

function backdropUrl(path: string | null) {
  return path ? `${BACKDROP_BASE}${path}` : ''
}

function monthKey(dateText: string) {
  const date = new Date(dateText)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

function App() {
  const [theme, setTheme] = useLocalStorage<'dark' | 'light'>('ct_theme', 'dark')
  const [activeTab, setActiveTab] = useState<Tab>('discover')
  const [genres, setGenres] = useState<Genre[]>([])
  const [feedMode, setFeedMode] = useState<FeedMode>('trending')
  const [query, setQuery] = useState('')
  const [suggestions, setSuggestions] = useState<MovieSummary[]>([])
  const [selectedGenre, setSelectedGenre] = useState<number | null>(null)
  const [personFilter, setPersonFilter] = useState<{ id: number; name: string; role: PersonRole } | null>(null)
  const [personQuery, setPersonQuery] = useState('')
  const [personSuggestions, setPersonSuggestions] = useState<Array<{ id: number; name: string }>>([])
  const [discoverMovies, setDiscoverMovies] = useState<MovieSummary[]>([])
  const [discoverPage, setDiscoverPage] = useState(1)
  const [hasMore, setHasMore] = useState(true)
  const [loadingDiscover, setLoadingDiscover] = useState(false)
  const [discoverError, setDiscoverError] = useState<string | null>(null)

  const [watchlists, setWatchlists] = useLocalStorage<Record<string, ListEntry[]>>('ct_watchlists', {
    'watch-later': [],
    watching: [],
    completed: [],
  })
  const [customLists, setCustomLists] = useLocalStorage<CustomList[]>('ct_custom_lists', [])
  const [ratings, setRatings] = useLocalStorage<Record<string, RatingReview>>('ct_ratings', {})

  const [activeListId, setActiveListId] = useState('watch-later')
  const [newListName, setNewListName] = useState('')
  const [selectedBulkIds, setSelectedBulkIds] = useState<number[]>([])
  const [bulkTargetList, setBulkTargetList] = useState('completed')
  const [draggedId, setDraggedId] = useState<number | null>(null)

  const [selectedMovieId, setSelectedMovieId] = useState<number | null>(null)
  const [movieDetails, setMovieDetails] = useState<MovieDetails | null>(null)
  const [detailsLoading, setDetailsLoading] = useState(false)
  const [detailsListTarget, setDetailsListTarget] = useState('watch-later')

  const [recommendations, setRecommendations] = useState<MovieSummary[]>([])
  const [statsTopPeople, setStatsTopPeople] = useState<{ actors: Array<{ name: string; count: number }>; directors: Array<{ name: string; count: number }> }>({
    actors: [],
    directors: [],
  })

  const [notificationEnabled, setNotificationEnabled] = useLocalStorage('ct_notifications', false)
  const [reminders, setReminders] = useState<Array<{ id: number; title: string; days: number }>>([])

  const fileImportRef = useRef<HTMLInputElement | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)

  const allListIds = useMemo(() => [...STATIC_LISTS.map((l) => l.id), ...customLists.map((l) => l.id)], [customLists])

  const allTrackedIds = useMemo(() => {
    const ids = new Set<number>()
    Object.values(watchlists).forEach((entries) => entries.forEach((entry) => ids.add(entry.movie.id)))
    return ids
  }, [watchlists])

  const activeEntries = watchlists[activeListId] ?? []

  const completedEntries = useMemo(() => watchlists.completed ?? [], [watchlists.completed])
  const watchedCount = completedEntries.length
  const totalWatchMinutes = completedEntries.reduce((acc, e) => acc + (e.movie.runtime ?? 110), 0)

  const averageRating = useMemo(() => {
    const vals = Object.values(ratings)
      .map((r) => r.rating)
      .filter((r) => r > 0)
    if (!vals.length) return 0
    return vals.reduce((acc, val) => acc + val, 0) / vals.length
  }, [ratings])

  const genreStats = useMemo(() => {
    const counts = new Map<number, number>()
    completedEntries.forEach((entry) => {
      ;(entry.movie.genre_ids ?? []).forEach((id) => counts.set(id, (counts.get(id) ?? 0) + 1))
    })
    return [...counts.entries()]
      .map(([id, count]) => ({
        id,
        name: genres.find((g) => g.id === id)?.name ?? `Genre ${id}`,
        count,
      }))
      .sort((a, b) => b.count - a.count)
  }, [completedEntries, genres])

  const monthlyStats = useMemo(() => {
    const counts = new Map<string, number>()
    completedEntries.forEach((entry) => {
      counts.set(monthKey(entry.addedAt), (counts.get(monthKey(entry.addedAt)) ?? 0) + 1)
    })
    return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [completedEntries])

  useEffect(() => {
    document.body.dataset.theme = theme
  }, [theme])

  useEffect(() => {
    loadPersistedCache()
  }, [])

  useEffect(() => {
    const fetchGenres = async () => {
      if (!API_KEY) return
      try {
        const data = await tmdbFetch<{ genres: Genre[] }>('/genre/movie/list', { language: 'en-US' })
        setGenres(data.genres)
      } catch {
        setGenres([])
      }
    }
    void fetchGenres()
  }, [])

  useEffect(() => {
    const run = async () => {
      if (!API_KEY || query.trim().length < 2) {
        setSuggestions([])
        return
      }
      try {
        const data = await tmdbFetch<{ results: MovieSummary[] }>('/search/movie', {
          query: query.trim(),
          page: 1,
          include_adult: 'false',
        })
        setSuggestions(data.results.slice(0, 6))
      } catch {
        setSuggestions([])
      }
    }

    const id = window.setTimeout(() => {
      void run()
    }, 220)

    return () => {
      window.clearTimeout(id)
    }
  }, [query])

  useEffect(() => {
    const run = async () => {
      if (!API_KEY || personQuery.trim().length < 2) {
        setPersonSuggestions([])
        return
      }
      try {
        const data = await tmdbFetch<{ results: Array<{ id: number; name: string; known_for_department: string }> }>('/search/person', {
          query: personQuery.trim(),
          page: 1,
          include_adult: 'false',
        })
        setPersonSuggestions(data.results.slice(0, 6).map((p) => ({ id: p.id, name: p.name })))
      } catch {
        setPersonSuggestions([])
      }
    }

    const id = window.setTimeout(() => {
      void run()
    }, 240)

    return () => {
      window.clearTimeout(id)
    }
  }, [personQuery])

  useEffect(() => {
    if (!selectedGenre && !personFilter && !query.trim()) {
      if (feedMode === 'search' || feedMode === 'filtered') setFeedMode('trending')
    }
    if (query.trim().length >= 2) setFeedMode('search')
    if (selectedGenre || personFilter) setFeedMode('filtered')
  }, [query, selectedGenre, personFilter, feedMode])

  useEffect(() => {
    setDiscoverMovies([])
    setDiscoverPage(1)
    setHasMore(true)
  }, [feedMode, selectedGenre, personFilter, query])

  useEffect(() => {
    const fetchPage = async () => {
      if (!API_KEY || loadingDiscover || !hasMore) return
      setLoadingDiscover(true)
      setDiscoverError(null)

      try {
        let data: { results: MovieSummary[]; total_pages: number }

        if (feedMode === 'trending') {
          data = await tmdbFetch('/trending/movie/week', { page: discoverPage })
        } else if (feedMode === 'popular') {
          data = await tmdbFetch('/movie/popular', { page: discoverPage })
        } else if (feedMode === 'search') {
          data = await tmdbFetch('/search/movie', {
            query: query.trim(),
            page: discoverPage,
            include_adult: 'false',
          })
        } else if (feedMode === 'recommended') {
          const topGenreIds = genreStats.slice(0, 3).map((g) => g.id)
          data = await tmdbFetch('/discover/movie', {
            page: discoverPage,
            with_genres: topGenreIds.join(','),
            sort_by: 'popularity.desc',
          })
        } else {
          data = await tmdbFetch('/discover/movie', {
            page: discoverPage,
            with_genres: selectedGenre ?? undefined,
            with_cast: personFilter?.role === 'actor' ? personFilter.id : undefined,
            with_crew: personFilter?.role === 'director' ? personFilter.id : undefined,
            sort_by: 'popularity.desc',
          })
        }

        const filtered = data.results.filter((movie) => !allTrackedIds.has(movie.id) || feedMode !== 'recommended')
        setDiscoverMovies((prev) => {
          const ids = new Set(prev.map((m) => m.id))
          const merged = [...prev]
          filtered.forEach((movie) => {
            if (!ids.has(movie.id)) merged.push(movie)
          })
          return merged
        })
        setHasMore(discoverPage < data.total_pages)
      } catch (err) {
        setDiscoverError(err instanceof Error ? err.message : 'Failed to load movies')
      } finally {
        setLoadingDiscover(false)
      }
    }

    void fetchPage()
  }, [allTrackedIds, discoverPage, feedMode, genreStats, hasMore, loadingDiscover, personFilter, query, selectedGenre])

  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && hasMore && !loadingDiscover && activeTab === 'discover') {
          setDiscoverPage((p) => p + 1)
        }
      },
      { rootMargin: '400px' },
    )

    const target = sentinelRef.current
    if (target) observer.observe(target)

    return () => {
      if (target) observer.unobserve(target)
      observer.disconnect()
    }
  }, [activeTab, hasMore, loadingDiscover])

  useEffect(() => {
    const run = async () => {
      const rankedGenres = genreStats.slice(0, 2).map((g) => g.id)
      if (!rankedGenres.length || !API_KEY) {
        setRecommendations([])
        return
      }
      try {
        const data = await tmdbFetch<{ results: MovieSummary[] }>('/discover/movie', {
          with_genres: rankedGenres.join(','),
          sort_by: 'vote_average.desc',
          'vote_count.gte': 250,
          page: 1,
        })
        setRecommendations(data.results.filter((m) => !allTrackedIds.has(m.id)).slice(0, 10))
      } catch {
        setRecommendations([])
      }
    }

    void run()
  }, [allTrackedIds, genreStats])

  useEffect(() => {
    const run = async () => {
      if (!API_KEY || completedEntries.length === 0) {
        setStatsTopPeople({ actors: [], directors: [] })
        return
      }
      const sample = completedEntries.slice(0, 10)
      const actorMap = new Map<string, number>()
      const directorMap = new Map<string, number>()

      await Promise.all(
        sample.map(async (entry) => {
          try {
            const credits = await tmdbFetch<{ cast: Array<{ name: string }>; crew: Array<{ name: string; job: string }> }>(
              `/movie/${entry.movie.id}/credits`,
              {},
            )
            credits.cast.slice(0, 3).forEach((p) => actorMap.set(p.name, (actorMap.get(p.name) ?? 0) + 1))
            credits.crew
              .filter((p) => p.job === 'Director')
              .slice(0, 1)
              .forEach((p) => directorMap.set(p.name, (directorMap.get(p.name) ?? 0) + 1))
          } catch {
            // Skip failed person stats for an item.
          }
        }),
      )

      const toSorted = (m: Map<string, number>) => [...m.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, 5)
      setStatsTopPeople({ actors: toSorted(actorMap), directors: toSorted(directorMap) })
    }

    void run()
  }, [completedEntries])

  useEffect(() => {
    const watchLater = watchlists['watch-later'] ?? []
    const now = Date.now()
    const pending = watchLater
      .map((entry) => {
        const days = Math.floor((now - new Date(entry.addedAt).getTime()) / (1000 * 60 * 60 * 24))
        return { id: entry.movie.id, title: entry.movie.title, days }
      })
      .filter((x) => x.days >= 90)
      .slice(0, 3)
    setReminders(pending)

    if (notificationEnabled && pending.length && 'Notification' in window && Notification.permission === 'granted') {
      const first = pending[0]
      if (first) {
        new Notification('CineTrack reminder', {
          body: `${first.title} has been in Watch Later for ${first.days} days.`,
        })
      }
    }
  }, [notificationEnabled, watchlists])

  useEffect(() => {
    const loadDetails = async () => {
      if (!selectedMovieId || !API_KEY) {
        setMovieDetails(null)
        return
      }
      setDetailsLoading(true)
      try {
        const details = await tmdbFetch<MovieDetails>(`/movie/${selectedMovieId}`, {
          append_to_response: 'credits,videos,similar',
          language: 'en-US',
        })
        setMovieDetails(details)
      } catch {
        setMovieDetails(null)
      } finally {
        setDetailsLoading(false)
      }
    }
    void loadDetails()
  }, [selectedMovieId])

  const addMovieToList = (movie: MovieSummary, listId: string) => {
    setWatchlists((prev) => {
      const current = prev[listId] ?? []
      if (current.some((entry) => entry.movie.id === movie.id)) return prev
      return {
        ...prev,
        [listId]: [{ movie, addedAt: new Date().toISOString() }, ...current],
      }
    })
  }

  const removeMovieFromList = (movieId: number, listId: string) => {
    setWatchlists((prev) => ({
      ...prev,
      [listId]: (prev[listId] ?? []).filter((entry) => entry.movie.id !== movieId),
    }))
    setSelectedBulkIds((prev) => prev.filter((id) => id !== movieId))
  }

  const moveMovie = (movieId: number, fromList: string, toList: string) => {
    if (fromList === toList) return
    const source = watchlists[fromList] ?? []
    const entry = source.find((item) => item.movie.id === movieId)
    if (!entry) return

    setWatchlists((prev) => {
      const cleanFrom = (prev[fromList] ?? []).filter((item) => item.movie.id !== movieId)
      const targetList = prev[toList] ?? []
      if (targetList.some((item) => item.movie.id === movieId)) {
        return { ...prev, [fromList]: cleanFrom }
      }
      const moved: ListEntry = {
        movie: entry.movie,
        addedAt: toList === 'completed' ? new Date().toISOString() : entry.addedAt,
      }
      return {
        ...prev,
        [fromList]: cleanFrom,
        [toList]: [moved, ...targetList],
      }
    })
  }

  const reorderActiveList = (fromMovieId: number, toMovieId: number) => {
    if (fromMovieId === toMovieId) return
    setWatchlists((prev) => {
      const list = [...(prev[activeListId] ?? [])]
      const fromIndex = list.findIndex((entry) => entry.movie.id === fromMovieId)
      const toIndex = list.findIndex((entry) => entry.movie.id === toMovieId)
      if (fromIndex < 0 || toIndex < 0) return prev
      const [moved] = list.splice(fromIndex, 1)
      if (!moved) return prev
      list.splice(toIndex, 0, moved)
      return { ...prev, [activeListId]: list }
    })
  }

  const toggleBulk = (movieId: number) => {
    setSelectedBulkIds((prev) => (prev.includes(movieId) ? prev.filter((id) => id !== movieId) : [...prev, movieId]))
  }

  const applyBulkMove = () => {
    const ids = [...selectedBulkIds]
    ids.forEach((id) => moveMovie(id, activeListId, bulkTargetList))
    setSelectedBulkIds([])
  }

  const applyBulkDelete = () => {
    setWatchlists((prev) => ({
      ...prev,
      [activeListId]: (prev[activeListId] ?? []).filter((entry) => !selectedBulkIds.includes(entry.movie.id)),
    }))
    setSelectedBulkIds([])
  }

  const createCustomList = () => {
    const name = newListName.trim()
    if (!name) return
    const id = `custom-${Date.now()}`
    setCustomLists((prev) => [...prev, { id, name }])
    setWatchlists((prev) => ({ ...prev, [id]: [] }))
    setNewListName('')
  }

  const deleteCustomList = (listId: string) => {
    setCustomLists((prev) => prev.filter((list) => list.id !== listId))
    setWatchlists((prev) => {
      const next = { ...prev }
      delete next[listId]
      return next
    })
    if (activeListId === listId) setActiveListId('watch-later')
  }

  const saveRatingReview = (movieId: number, rating: number, review: string) => {
    setRatings((prev) => ({
      ...prev,
      [String(movieId)]: { rating, review, updatedAt: new Date().toISOString() },
    }))
  }

  const requestNotifications = async (enabled: boolean) => {
    if (!enabled) {
      setNotificationEnabled(false)
      return
    }
    if (!('Notification' in window)) return
    if (Notification.permission !== 'granted') {
      await Notification.requestPermission()
    }
    setNotificationEnabled(Notification.permission === 'granted')
  }

  const exportData = () => {
    const payload: ImportPayload = {
      watchlists,
      customLists,
      ratings,
      theme,
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `cinetrack-backup-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  const importData = async (file: File) => {
    try {
      const text = await file.text()
      const payload = JSON.parse(text) as ImportPayload
      if (payload.watchlists) setWatchlists(payload.watchlists)
      if (payload.customLists) setCustomLists(payload.customLists)
      if (payload.ratings) setRatings(payload.ratings)
      if (payload.theme) setTheme(payload.theme)
      setActiveListId('watch-later')
    } catch {
      // Invalid import file.
    }
  }

  const selectedMovieFeedback = selectedMovieId ? ratings[String(selectedMovieId)] : undefined
  const trailer = movieDetails?.videos?.results.find((video) => video.site === 'YouTube' && video.type === 'Trailer')
  const currentDirector = movieDetails?.credits?.crew.find((person) => person.job === 'Director')

  return (
    <div className="app-shell">
      <header className="hero" style={movieDetails?.backdrop_path ? { backgroundImage: `url(${backdropUrl(movieDetails.backdrop_path)})` } : undefined}>
        <div className="hero-overlay" />
        <div className="hero-content">
          <p className="kicker">CineTrack Lite</p>
          <h1>Track movies instantly. No account required.</h1>
          <p>All watchlists, ratings, and analytics stay in your browser.</p>
          <div className="top-actions">
            <button className="primary" onClick={() => setActiveTab('discover')}>
              Discover
            </button>
            <button onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? 'Switch to Light' : 'Switch to Dark'}</button>
          </div>
        </div>
      </header>

      <main className="main-content">
        {!API_KEY ? <p className="error">Missing TMDB key. Add `VITE_TMDB_API_KEY` to `.env` and restart dev server.</p> : null}

        {reminders.length ? (
          <div className="warning-card">
            <strong>Reminder:</strong> {reminders[0]?.title} has been waiting for {reminders[0]?.days} days.
          </div>
        ) : null}

        <nav className="tabs desktop-tabs">
          <button className={activeTab === 'discover' ? 'active' : ''} onClick={() => setActiveTab('discover')}>
            Discover
          </button>
          <button className={activeTab === 'watchlists' ? 'active' : ''} onClick={() => setActiveTab('watchlists')}>
            Watchlists
          </button>
          <button className={activeTab === 'stats' ? 'active' : ''} onClick={() => setActiveTab('stats')}>
            Stats
          </button>
          <button className={activeTab === 'settings' ? 'active' : ''} onClick={() => setActiveTab('settings')}>
            Settings
          </button>
        </nav>

        {activeTab === 'discover' && (
          <section>
            <div className="search-sticky">
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search title..."
                aria-label="Search by movie title"
              />
              {!!suggestions.length && query.trim().length >= 2 ? (
                <div className="suggestions">
                  {suggestions.map((s) => (
                    <button
                      key={s.id}
                      onClick={() => {
                        setQuery(s.title)
                        setSuggestions([])
                        setSelectedMovieId(s.id)
                      }}
                    >
                      {s.title}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="filters">
              <select value={feedMode} onChange={(e) => setFeedMode(e.target.value as FeedMode)}>
                <option value="trending">Trending</option>
                <option value="popular">Popular</option>
                <option value="recommended">For You</option>
              </select>
              <select value={selectedGenre ?? ''} onChange={(e) => setSelectedGenre(e.target.value ? Number(e.target.value) : null)}>
                <option value="">All Genres</option>
                {genres.map((genre) => (
                  <option key={genre.id} value={genre.id}>
                    {genre.name}
                  </option>
                ))}
              </select>
              <select
                value={personFilter?.role ?? ''}
                onChange={(e) =>
                  setPersonFilter((prev) =>
                    prev
                      ? {
                          ...prev,
                          role: (e.target.value || 'actor') as PersonRole,
                        }
                      : null,
                  )
                }
              >
                <option value="">Role</option>
                <option value="actor">Actor</option>
                <option value="director">Director</option>
              </select>
              <input value={personQuery} onChange={(e) => setPersonQuery(e.target.value)} placeholder="Actor/Director" aria-label="Search actor or director" />
              {personSuggestions.length > 0 ? (
                <div className="person-suggest">
                  {personSuggestions.map((person) => (
                    <button
                      key={person.id}
                      onClick={() => {
                        setPersonFilter((prev) => ({ id: person.id, name: person.name, role: prev?.role ?? 'actor' }))
                        setPersonQuery(person.name)
                        setPersonSuggestions([])
                      }}
                    >
                      {person.name}
                    </button>
                  ))}
                </div>
              ) : null}
              <button
                onClick={() => {
                  setSelectedGenre(null)
                  setPersonFilter(null)
                  setPersonQuery('')
                }}
              >
                Reset Filters
              </button>
            </div>

            {discoverError ? <p className="error">{discoverError}</p> : null}

            <div className="movie-grid">
              {discoverMovies.map((movie) => (
                <article key={movie.id} className="movie-card" onClick={() => setSelectedMovieId(movie.id)}>
                  <img src={imageUrl(movie.poster_path)} alt={movie.title} loading="lazy" />
                  <div className="movie-meta">
                    <h3>{movie.title}</h3>
                    <p>{(movie.release_date ?? 'Unknown').slice(0, 4)}</p>
                    <div className="card-actions" onClick={(e) => e.stopPropagation()}>
                      {allListIds.map((listId) => (
                        <button key={listId} onClick={() => addMovieToList(movie, listId)}>
                          + {listLabel(listId, customLists)}
                        </button>
                      ))}
                    </div>
                    <p className="overview">{movie.overview || 'No overview available.'}</p>
                  </div>
                </article>
              ))}
            </div>
            {loadingDiscover ? <p className="status">Loading more movies...</p> : null}
            <div ref={sentinelRef} />
          </section>
        )}

        {activeTab === 'watchlists' && (
          <section>
            <div className="list-toolbar">
              <div className="tabs">
                {[...STATIC_LISTS, ...customLists].map((list) => (
                  <button key={list.id} className={activeListId === list.id ? 'active' : ''} onClick={() => setActiveListId(list.id)}>
                    {list.name}
                  </button>
                ))}
              </div>
              <div className="custom-list-creator">
                <input value={newListName} onChange={(e) => setNewListName(e.target.value)} placeholder="New custom list" />
                <button onClick={createCustomList}>Create</button>
              </div>
            </div>

            {customLists.some((l) => l.id === activeListId) ? (
              <button className="danger" onClick={() => deleteCustomList(activeListId)}>
                Delete This Custom List
              </button>
            ) : null}

            <div className="bulk-tools">
              <span>{selectedBulkIds.length} selected</span>
              <select value={bulkTargetList} onChange={(e) => setBulkTargetList(e.target.value)}>
                {allListIds.map((id) => (
                  <option key={id} value={id}>
                    {listLabel(id, customLists)}
                  </option>
                ))}
              </select>
              <button onClick={applyBulkMove} disabled={selectedBulkIds.length === 0}>
                Move Selected
              </button>
              <button onClick={applyBulkDelete} disabled={selectedBulkIds.length === 0}>
                Delete Selected
              </button>
            </div>

            <div className="list-items">
              {activeEntries.map((entry) => (
                <article
                  key={entry.movie.id}
                  className="list-row"
                  draggable
                  onDragStart={() => setDraggedId(entry.movie.id)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    if (draggedId !== null) reorderActiveList(draggedId, entry.movie.id)
                    setDraggedId(null)
                  }}
                >
                  <input
                    type="checkbox"
                    checked={selectedBulkIds.includes(entry.movie.id)}
                    onChange={() => toggleBulk(entry.movie.id)}
                    aria-label={`Select ${entry.movie.title}`}
                  />
                  <img src={imageUrl(entry.movie.poster_path)} alt={entry.movie.title} loading="lazy" />
                  <div className="row-main" onClick={() => setSelectedMovieId(entry.movie.id)}>
                    <h3>{entry.movie.title}</h3>
                    <p>Saved {new Date(entry.addedAt).toLocaleDateString()}</p>
                    <p>Rating: {ratings[String(entry.movie.id)]?.rating ?? 'Not rated'}</p>
                  </div>
                  <div className="row-actions">
                    <select value={activeListId} onChange={(e) => moveMovie(entry.movie.id, activeListId, e.target.value)}>
                      {allListIds.map((id) => (
                        <option key={id} value={id}>
                          {listLabel(id, customLists)}
                        </option>
                      ))}
                    </select>
                    <button onClick={() => removeMovieFromList(entry.movie.id, activeListId)}>Remove</button>
                  </div>
                </article>
              ))}
              {!activeEntries.length ? <p className="status">This list is empty.</p> : null}
            </div>
          </section>
        )}

        {activeTab === 'stats' && (
          <section className="stats-grid">
            <article className="panel">
              <h3>Personal Analytics</h3>
              <p>Total watched: {watchedCount}</p>
              <p>Total watch time: {Math.round(totalWatchMinutes / 60)} hours</p>
              <p>Average rating: {averageRating ? averageRating.toFixed(1) : 'N/A'}</p>
              <p>Favorite genres: {genreStats.slice(0, 3).map((g) => g.name).join(', ') || 'N/A'}</p>
            </article>
            <article className="panel">
              <h3>Genre Split</h3>
              {genreStats.slice(0, 6).map((g) => (
                <div key={g.id} className="bar-row">
                  <span>{g.name}</span>
                  <div>
                    <em style={{ width: `${Math.max(10, g.count * 18)}px` }}>{g.count}</em>
                  </div>
                </div>
              ))}
              {!genreStats.length ? <p className="status">Add movies to Completed to generate charts.</p> : null}
            </article>
            <article className="panel">
              <h3>Monthly Activity</h3>
              {monthlyStats.map(([month, count]) => (
                <div key={month} className="bar-row">
                  <span>{month}</span>
                  <div>
                    <em style={{ width: `${Math.max(10, count * 26)}px` }}>{count}</em>
                  </div>
                </div>
              ))}
            </article>
            <article className="panel">
              <h3>Most Watched People</h3>
              <p>Actors: {statsTopPeople.actors.map((p) => `${p.name} (${p.count})`).join(', ') || 'N/A'}</p>
              <p>Directors: {statsTopPeople.directors.map((p) => `${p.name} (${p.count})`).join(', ') || 'N/A'}</p>
            </article>
            <article className="panel full">
              <h3>Because You Watched...</h3>
              <div className="mini-grid">
                {recommendations.map((movie) => (
                  <button key={movie.id} className="mini-card" onClick={() => setSelectedMovieId(movie.id)}>
                    <img src={imageUrl(movie.poster_path)} alt={movie.title} loading="lazy" />
                    <span>{movie.title}</span>
                  </button>
                ))}
                {!recommendations.length ? <p className="status">Rate and complete a few movies to unlock recommendations.</p> : null}
              </div>
            </article>
          </section>
        )}

        {activeTab === 'settings' && (
          <section className="settings">
            <article className="panel">
              <h3>Privacy</h3>
              <p>No account. No personal data collection. Everything is stored in this browser only.</p>
              <p className="warning">Data will be lost if browser storage is cleared.</p>
            </article>
            <article className="panel">
              <h3>Theme</h3>
              <button onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? 'Use Light Mode' : 'Use Dark Mode'}</button>
            </article>
            <article className="panel">
              <h3>Backup</h3>
              <button onClick={exportData}>Export JSON Backup</button>
              <button onClick={() => fileImportRef.current?.click()}>Import JSON Backup</button>
              <input
                ref={fileImportRef}
                type="file"
                accept="application/json"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  if (file) {
                    void importData(file)
                  }
                  e.target.value = ''
                }}
              />
            </article>
            <article className="panel">
              <h3>Notifications</h3>
              <label>
                <input
                  type="checkbox"
                  checked={notificationEnabled}
                  onChange={(e) => {
                    void requestNotifications(e.target.checked)
                  }}
                />
                Enable browser reminders for old Watch Later items
              </label>
            </article>
          </section>
        )}
      </main>

      {selectedMovieId ? (
        <aside className="details-modal" role="dialog" aria-modal="true" aria-label="Movie details">
          <div className="details-card">
            <button className="close" onClick={() => setSelectedMovieId(null)}>
              Close
            </button>
            {detailsLoading || !movieDetails ? (
              <p className="status">Loading details...</p>
            ) : (
              <>
                <div className="details-header">
                  <img src={imageUrl(movieDetails.poster_path)} alt={movieDetails.title} />
                  <div>
                    <h2>{movieDetails.title}</h2>
                    <p>{movieDetails.release_date?.slice(0, 4)} | {movieDetails.runtime ?? 'N/A'} min</p>
                    <p>Director: {currentDirector?.name ?? 'N/A'}</p>
                    <p>Genres: {movieDetails.genres?.map((g) => g.name).join(', ') || 'N/A'}</p>
                    <p>Public TMDB rating: {movieDetails.vote_average?.toFixed(1) ?? 'N/A'}</p>
                  </div>
                </div>
                <p>{movieDetails.overview}</p>
                <p>Cast: {movieDetails.credits?.cast.slice(0, 6).map((c) => c.name).join(', ') || 'N/A'}</p>

                {trailer ? (
                  <div className="trailer-wrap">
                    <iframe
                      src={`https://www.youtube.com/embed/${trailer.key}`}
                      title="Movie trailer"
                      loading="lazy"
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                      allowFullScreen
                    />
                  </div>
                ) : null}

                <div className="details-controls">
                  <select value={detailsListTarget} onChange={(e) => setDetailsListTarget(e.target.value)}>
                    {allListIds.map((id) => (
                      <option key={id} value={id}>
                        {listLabel(id, customLists)}
                      </option>
                    ))}
                  </select>
                  <button onClick={() => addMovieToList(movieDetails, detailsListTarget)}>Add to list</button>
                </div>

                <div className="rating-block">
                  <p>Your rating:</p>
                  <div className="stars">
                    {[1, 2, 3, 4, 5].map((star) => (
                      <button
                        key={star}
                        className={star <= (selectedMovieFeedback?.rating ?? 0) ? 'filled' : ''}
                        onClick={() => saveRatingReview(movieDetails.id, star, selectedMovieFeedback?.review ?? '')}
                      >
                        {star}
                      </button>
                    ))}
                  </div>
                  <textarea
                    placeholder="Optional short review"
                    value={selectedMovieFeedback?.review ?? ''}
                    onChange={(e) => saveRatingReview(movieDetails.id, selectedMovieFeedback?.rating ?? 0, e.target.value)}
                  />
                </div>

                <h3>Similar Movies</h3>
                <div className="mini-grid">
                  {movieDetails.similar?.results.slice(0, 8).map((movie) => (
                    <button key={movie.id} className="mini-card" onClick={() => setSelectedMovieId(movie.id)}>
                      <img src={imageUrl(movie.poster_path)} alt={movie.title} loading="lazy" />
                      <span>{movie.title}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </aside>
      ) : null}

      <nav className="tabs mobile-tabs">
        <button className={activeTab === 'discover' ? 'active' : ''} onClick={() => setActiveTab('discover')}>
          Discover
        </button>
        <button className={activeTab === 'watchlists' ? 'active' : ''} onClick={() => setActiveTab('watchlists')}>
          Lists
        </button>
        <button className={activeTab === 'stats' ? 'active' : ''} onClick={() => setActiveTab('stats')}>
          Stats
        </button>
        <button className={activeTab === 'settings' ? 'active' : ''} onClick={() => setActiveTab('settings')}>
          Settings
        </button>
      </nav>
    </div>
  )
}

export default App
