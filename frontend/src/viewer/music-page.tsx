/** 音乐栏目入口，将音乐索引、来源信息和播放选项交给共用音频列表。 */

import { useMemo } from 'react'
import { DotNavigation } from '@/components/dot-navigation'
import { isMusicDLTrackLibrary, musicDLSourceName, musicDLTrackUrl, type MusicDLTrackLibrary } from '@/lib/audiovisual'
import { orderResources } from '@/lib/resource-order'
import { libraryAsset, useLibrary, useLibraryFavorites } from '@/lib/use-library'
import { useAccessibleLibrary, useLibraryCategories } from '@/lib/use-library-categories'
import { AudioLibrary, type AudioEntry } from './audio-library'
import type { PlaybackOwnership } from './audio-player'
import { LibraryFooter } from './library-ui'
import { ViewerHeader } from './viewer-header'

const tracksIn = (data: MusicDLTrackLibrary) => orderResources(data.tracks, data.order)

export function MusicPage({ pageVisible, ownsPlayback, onPlaybackStart }: PlaybackOwnership) {
  const musicDL = useLibrary('library/musicdl-tracks.json', isMusicDLTrackLibrary)
  const favoriteState = useLibraryFavorites('music')
  const categoryState = useLibraryCategories<MusicDLTrackLibrary>('music')
  const data = useAccessibleLibrary(musicDL.data, categoryState.unlockedData, tracksIn)
  const entries = useMemo<AudioEntry[]>(() => (data?.items ?? []).map((track) => ({
    id: track.id, title: track.title, url: musicDLTrackUrl(track.id),
    artists: track.artist, album: track.album, cover: track.cover && libraryAsset(track.cover),
    duration: track.duration, source: musicDLSourceName(track.id), tags: track.tags ?? [],
    description: track.description, customMarkdown: track.customMarkdown, media: track.media, playbackUrl: track.playbackUrl,
  })), [data])
  const loading = !data && !musicDL.error

  return <div className="gallery-shell">
    <DotNavigation />
    <ViewerHeader section="music" />
    <main className="gallery-main library-main">
      <AudioLibrary entries={entries} error={musicDL.error} loading={loading}
        retry={musicDL.retry} favoriteState={favoriteState} categoryState={categoryState} tagCategories={data?.tagCategories}
        pageVisible={pageVisible} ownsPlayback={ownsPlayback} onPlaybackStart={onPlaybackStart} />
      <LibraryFooter label="音乐收藏" />
    </main>
  </div>
}
