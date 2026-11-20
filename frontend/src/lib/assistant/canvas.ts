import { CaptureUpdateAction, getCommonBounds } from '@excalidraw/excalidraw'
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import type { AppState, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type { ScenePoint } from './types'

/**
 * The UI part's glue between a turn and the live Excalidraw canvas: where the
 * user is looking, how a turn's steps become one undo step, and bringing the
 * result into view. Knows Excalidraw, not React or the providers.
 */

type Viewport = Pick<AppState, 'scrollX' | 'scrollY' | 'width' | 'height' | 'zoom'>

/** The scene rectangle the canvas shows. Excalidraw maps a screen point to `screen / zoom - scroll`. */
function visibleSceneBox({ scrollX, scrollY, width, height, zoom }: Viewport) {
  return { x: -scrollX, y: -scrollY, width: width / zoom.value, height: height / zoom.value }
}

export function viewportCenter(appState: Viewport): ScenePoint {
  const box = visibleSceneBox(appState)
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/** One step's elements go on the canvas but stay out of undo history until the turn is committed. */
export function pushTurnStep(api: ExcalidrawImperativeAPI, elements: readonly ExcalidrawElement[]) {
  api.updateScene({ elements: elements as ExcalidrawElement[], captureUpdate: CaptureUpdateAction.EVENTUALLY })
}

/**
 * Records everything the turn did since `before` as a single undo step.
 *
 * The steps went in as `EVENTUALLY`, so the store's snapshot is still the
 * scene from before the turn. A plain `IMMEDIATELY` update cannot close that
 * out: it treats any element the snapshot has never seen as someone else's
 * work in progress and leaves it out of the step, so the nodes the turn added
 * would never be undone. Putting the pre-turn scene back first (`NEVER`, so the
 * snapshot stays where it is) and then the current one (`IMMEDIATELY`) makes the
 * store diff the two scenes directly. Both updates land in one render, so
 * nothing flickers, and `onChange` reports only the final scene.
 */
export function commitTurn(api: ExcalidrawImperativeAPI, before: readonly ExcalidrawElement[]) {
  const after = api.getSceneElementsIncludingDeleted()
  api.updateScene({ elements: before as ExcalidrawElement[], captureUpdate: CaptureUpdateAction.NEVER })
  api.updateScene({ elements: after as ExcalidrawElement[], captureUpdate: CaptureUpdateAction.IMMEDIATELY })
}

/** Room left around revealed content, in screen pixels, so it does not touch the canvas edge. */
const REVEAL_MARGIN = 24
/** A fitted diagram fills this share of the canvas, leaving some air around it. */
const FIT_FACTOR = 0.9

/**
 * Brings what the turn changed into view, and leaves the view alone when it is
 * already fully visible. A canvas that was empty before is fitted to its new
 * content, as a newly opened drawing is.
 */
export function revealTurn(api: ExcalidrawImperativeAPI, before: readonly ExcalidrawElement[], wasEmpty: boolean) {
  const versions = new Map(before.map((element) => [element.id, element.version]))
  const touched = api
    .getSceneElements()
    .filter((element) => versions.get(element.id) !== element.version)
  if (!touched.length) {
    return
  }
  if (wasEmpty) {
    api.scrollToContent(undefined, { fitToContent: true, viewportZoomFactor: FIT_FACTOR, animate: true })
    return
  }
  const appState = api.getAppState()
  const view = visibleSceneBox(appState)
  const margin = REVEAL_MARGIN / appState.zoom.value
  const [minX, minY, maxX, maxY] = getCommonBounds(touched)
  const inside =
    minX >= view.x + margin &&
    minY >= view.y + margin &&
    maxX <= view.x + view.width - margin &&
    maxY <= view.y + view.height - margin
  if (inside) {
    return
  }
  // Centre on the change when it fits at the current zoom; zoom out only when it must.
  const fits = maxX - minX <= view.width - 2 * margin && maxY - minY <= view.height - 2 * margin
  api.scrollToContent(touched, { fitToContent: !fits, viewportZoomFactor: FIT_FACTOR, animate: true })
}
