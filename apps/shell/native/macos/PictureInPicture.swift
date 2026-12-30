import AVKit
import AppKit
import CoreImage
import CoreMedia
import CoreVideo
import IOSurface

// Bark's Picture in Picture player: the Mac's own (AVKit's), for a video of any engine. An engine hands it
// the video's frames and playback, and does what the player asks of the video (`PictureInPictureVideo`);
// the player knows nothing else of the engine, and the shell nothing of the player: a page's video enters
// and leaves Picture in Picture as the page or the shell asks (`requestPictureInPicture`), whatever draws it.
// One video at a time, as macOS has one such player.

/// A video in Bark's player, as its engine answers for it.
public protocol PictureInPictureVideo: AnyObject {
  func play()
  func pause()
  /// To `seconds` from the start.
  func seek(to seconds: Double)
  /// The person closed the player: the video leaves Picture in Picture, paused.
  func close()
  /// The person asked for the video's page: it leaves Picture in Picture playing, and its tab shows.
  func returnToPage()
}

/// What a video in the player is doing.
public enum PictureInPicturePlayback {
  case playing, paused, ended
}

/// `BARK_PIP_TRACE=1` says on standard error what the player does; `BARK_PIP_SNAPSHOT` names a PNG it
/// writes the first frame of each video to: a headless run's only view of it.
private let trace = ProcessInfo.processInfo.environment["BARK_PIP_TRACE"] == "1"
private let snapshot = ProcessInfo.processInfo.environment["BARK_PIP_SNAPSHOT"]
private func say(_ line: @autoclosure () -> String) {
  if trace { FileHandle.standardError.write(Data("[pip] \(line())\n".utf8)) }
}

public final class PictureInPicturePlayer: NSObject {
  public static let shared = PictureInPicturePlayer()

  /// The video in the player, from `open` until it closes.
  private var video: PictureInPictureVideo?
  private var layer: AVSampleBufferDisplayLayer?
  private var controller: AVPictureInPictureController?
  /// Controllers whose video ended while starting or stopping, kept alive until AVKit finishes teardown.
  private var retiring = [AVPictureInPictureController]()
  /// Holds the layer in a window, as AVKit asks of a layer it floats, unseen and taking no click.
  private var host: NSWindow?
  private var possible: NSKeyValueObservation?
  private var timebase: CMTimebase?
  private var pool: CVPixelBufferPool?
  private var poolSize = CGSize.zero
  private var format: CMVideoFormatDescription?
  private var playback = PictureInPicturePlayback.paused
  private var position = 0.0
  private var duration = -1.0
  private var rate = 1.0
  /// Whether the person asked for the page, so the player's stop returns to it instead of closing.
  private var returning = false
  private var frames = 0
  /// Whether the player has asked AVKit to float this video.
  private var started = false
  /// Lays the player out again as its window's size changes (`fill`).
  private var resizing: NSObjectProtocol?

  /// Floats `video`, `size` points at first, in the player. A video already there leaves it, closed.
  public func open(_ video: PictureInPictureVideo, size: CGSize) {
    if let previous = self.video, previous !== video {
      end()
      previous.close()
    }
    self.video = video
    returning = false
    frames = 0
    started = false
    say("open \(Int(size.width))x\(Int(size.height))")
    let layer = AVSampleBufferDisplayLayer()
    layer.videoGravity = .resizeAspect
    var timebase: CMTimebase?
    CMTimebaseCreateWithSourceClock(
      allocator: kCFAllocatorDefault, sourceClock: CMClockGetHostTimeClock(), timebaseOut: &timebase)
    if let timebase {
      CMTimebaseSetTime(timebase, time: .zero)
      CMTimebaseSetRate(timebase, rate: 0)
      layer.controlTimebase = timebase
    }
    self.timebase = timebase
    self.layer = layer

    let side = max(size.width, size.height)
    let scale = side > 0 ? 320 / side : 1
    let frame = NSRect(
      x: 0, y: 0, width: max(16, size.width * scale), height: max(9, size.height * scale))
    let host = NSPanel(
      contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    host.isReleasedWhenClosed = false
    host.ignoresMouseEvents = true
    host.hasShadow = false
    host.backgroundColor = .clear
    host.isOpaque = false
    host.alphaValue = 0
    host.collectionBehavior = [.canJoinAllSpaces, .ignoresCycle, .transient]
    host.isExcludedFromWindowsMenu = true
    let view = NSView(frame: frame)
    view.wantsLayer = true
    layer.frame = view.bounds
    view.layer?.addSublayer(layer)
    host.contentView = view
    if let screen = NSScreen.main {
      host.setFrameOrigin(NSPoint(x: screen.visibleFrame.maxX - frame.width, y: screen.visibleFrame.minY))
    }
    host.orderFrontRegardless()
    self.host = host

    let controller = AVPictureInPictureController(
      contentSource: .init(sampleBufferDisplayLayer: layer, playbackDelegate: self))
    controller.delegate = self
    self.controller = controller
    possible = controller.observe(\.isPictureInPicturePossible, options: [.initial, .new]) {
      [weak self] controller, _ in
      say("possible \(controller.isPictureInPicturePossible)")
      DispatchQueue.main.async { self?.float() }
    }
  }

  /// Floats the player once AVKit can and the layer has a frame: AVKit sizes its window by the video, and
  /// with none yet it has no size to lay out (an invalid, NaN geometry AppKit traps on).
  private func float() {
    guard let controller, controller.isPictureInPicturePossible, !controller.isPictureInPictureActive,
      !started, frames > 0
    else { return }
    // macOS floats the player in a process of its own (PIPAgent), which a headless run cannot hide: it
    // takes the frames and playback, and floats nothing.
    guard !headless else { return say("headless: not floated") }
    started = true
    say("start")
    controller.startPictureInPicture()
  }

  /// A frame of `video`: `width` by `height` BGRA pixels, premultiplied, `stride` bytes a row, only read
  /// during the call.
  public func show(
    _ video: PictureInPictureVideo, pixels: UnsafeRawPointer, width: Int, height: Int, stride: Int
  ) {
    guard video === self.video, width > 0, height > 0, let buffer = pixelBuffer(width, height) else {
      return
    }
    CVPixelBufferLockBaseAddress(buffer, [])
    if let base = CVPixelBufferGetBaseAddress(buffer) {
      let rowBytes = CVPixelBufferGetBytesPerRow(buffer)
      let length = min(rowBytes, stride, width * 4)
      for row in 0..<height {
        (base + row * rowBytes).copyMemory(from: pixels + row * stride, byteCount: length)
      }
    }
    CVPixelBufferUnlockBaseAddress(buffer, [])
    show(video, buffer)
  }

  /// A frame of `video` in GPU memory, shown as it is, never copied: `surface` holds BGRA pixels, of which
  /// `crop` is the picture. The engine draws nothing into it while the player may show it.
  public func show(_ video: PictureInPictureVideo, surface: IOSurfaceRef, crop: CGRect) {
    guard video === self.video else { return }
    var wrapped: Unmanaged<CVPixelBuffer>?
    guard CVPixelBufferCreateWithIOSurface(kCFAllocatorDefault, surface, nil, &wrapped) == kCVReturnSuccess,
      let buffer = wrapped?.takeRetainedValue()
    else { return }
    let width = CGFloat(CVPixelBufferGetWidth(buffer))
    let height = CGFloat(CVPixelBufferGetHeight(buffer))
    if crop.width > 0, crop.height > 0, crop.width < width || crop.height < height {
      // The clean aperture is the picture, from the buffer's centre.
      let aperture: [CFString: Any] = [
        kCVImageBufferCleanApertureWidthKey: crop.width,
        kCVImageBufferCleanApertureHeightKey: crop.height,
        kCVImageBufferCleanApertureHorizontalOffsetKey: crop.midX - width / 2,
        kCVImageBufferCleanApertureVerticalOffsetKey: crop.midY - height / 2,
      ]
      CVBufferSetAttachment(
        buffer, kCVImageBufferCleanApertureKey, aperture as CFDictionary, .shouldPropagate)
    }
    if let sRGB = CGColorSpace(name: CGColorSpace.sRGB) {
      CVBufferSetAttachment(buffer, kCVImageBufferCGColorSpaceKey, sRGB, .shouldPropagate)
    }
    if frames == 0 { say("frames in GPU memory") }
    show(video, buffer)
  }

  private func write(_ buffer: CVPixelBuffer, to path: String) {
    let image = CIImage(cvPixelBuffer: buffer)
    guard let cg = CIContext().createCGImage(image, from: image.extent) else { return }
    let rep = NSBitmapImageRep(cgImage: cg)
    try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
    say("snapshot \(path)")
  }

  /// A frame of `video`, as a pixel buffer.
  public func show(_ video: PictureInPictureVideo, _ buffer: CVPixelBuffer) {
    guard video === self.video, let layer else { return }
    if format == nil || !CMVideoFormatDescriptionMatchesImageBuffer(format!, imageBuffer: buffer) {
      format = nil
      CMVideoFormatDescriptionCreateForImageBuffer(
        allocator: kCFAllocatorDefault, imageBuffer: buffer, formatDescriptionOut: &format)
    }
    guard let format else { return }
    let now = timebase.map { CMTimebaseGetTime($0) } ?? .zero
    var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: now, decodeTimeStamp: .invalid)
    var sample: CMSampleBuffer?
    CMSampleBufferCreateReadyWithImageBuffer(
      allocator: kCFAllocatorDefault, imageBuffer: buffer, formatDescription: format,
      sampleTiming: &timing, sampleBufferOut: &sample)
    guard let sample else { return }
    // Shown as it comes: the engine paces the frames, not the timebase.
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true),
      CFArrayGetCount(attachments) > 0
    {
      let first = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
      CFDictionarySetValue(
        first, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
        Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
    }
    if layer.status == .failed { layer.flush() }
    layer.enqueue(sample)
    frames += 1
    if frames == 1 || frames % 300 == 0 {
      say("frame \(frames) \(CVPixelBufferGetWidth(buffer))x\(CVPixelBufferGetHeight(buffer))")
    }
    if frames == 30, let snapshot { write(buffer, to: snapshot) }
    if frames == 1 { float() }
  }

  /// What `video` is doing: `position` and `duration` in seconds, `duration` negative when unknown and
  /// infinite for a live stream.
  public func update(
    _ video: PictureInPictureVideo, playback: PictureInPicturePlayback, position: Double,
    duration: Double, rate: Double
  ) {
    guard video === self.video else { return }
    say("playback \(playback) at \(position) of \(duration)")
    self.playback = playback
    self.position = position.isFinite ? max(0, position) : 0
    self.duration = duration
    self.rate = rate
    if let timebase {
      CMTimebaseSetTime(timebase, time: CMTime(seconds: self.position, preferredTimescale: 600))
      CMTimebaseSetRate(timebase, rate: playback == .playing ? rate : 0)
    }
    controller?.invalidatePlaybackState()
  }

  /// `video` left Picture in Picture of itself (its page asked, or it went): the player closes.
  public func close(_ video: PictureInPictureVideo) {
    guard video === self.video else { return }
    end()
  }

  /// Puts the player away, telling no video.
  private func end() {
    if video != nil { say("end") }
    let active = controller
    let wasStarted = started
    video = nil
    started = false
    possible = nil
    if let resizing { NotificationCenter.default.removeObserver(resizing) }
    resizing = nil
    controller = nil
    if let active, active.isPictureInPictureActive || wasStarted {
      retiring.append(active)
      if active.isPictureInPictureActive { active.stopPictureInPicture() }
    } else {
      active?.delegate = nil
    }
    layer?.flushAndRemoveImage()
    layer = nil
    host?.orderOut(nil)
    host = nil
    timebase = nil
    format = nil
  }

  /// AVKit on macOS 26 lays the player out wrong (Apple FB22411168): it shows the layer at the layer's own
  /// size, in the bottom-left of the player's window, and an empty view of its own
  /// (`AVPictureInPictureCALayerHostView`) left where it laid it out for the first size covers part of the
  /// picture in black, as it does a 4:3 video's top. The player's window is a panel of AVKit's in this
  /// process: the layer takes its size, the empty view goes, and both again as the player's size changes
  /// (the person resizes it, or the video's shape changes). Should AVKit name these otherwise, nothing here
  /// happens and the picture is as AVKit draws it. An earlier macOS lays the player out itself.
  private func fill() {
    guard ProcessInfo.processInfo.isOperatingSystemAtLeast(.init(majorVersion: 26, minorVersion: 0, patchVersion: 0)),
      let content = NSApp.windows.last(where: {
        $0.isVisible && String(describing: type(of: $0)).contains("PIPPanel")
      })?.contentView
    else { return say("fill: no player window") }
    content.postsFrameChangedNotifications = true
    let follow = { [weak self, weak content] in
      guard let self, let size = content?.bounds.size, size.width > 0, size.height > 0 else { return }
      say("fill \(Int(size.width))x\(Int(size.height))")
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      self.host?.setContentSize(size)
      self.layer?.frame = CGRect(origin: .zero, size: size)
      if let content { Self.hideEmptyHost(in: content) }
      CATransaction.commit()
    }
    follow()
    if let resizing { NotificationCenter.default.removeObserver(resizing) }
    resizing = NotificationCenter.default.addObserver(
      forName: NSView.frameDidChangeNotification, object: content, queue: .main
    ) { _ in follow() }
  }

  private static func hideEmptyHost(in view: NSView) {
    if String(describing: type(of: view)) == "AVPictureInPictureCALayerHostView" {
      view.isHidden = true
    }
    view.subviews.forEach(hideEmptyHost)
  }

  private func pixelBuffer(_ width: Int, _ height: Int) -> CVPixelBuffer? {
    let size = CGSize(width: width, height: height)
    if pool == nil || poolSize != size {
      pool = nil
      poolSize = size
      let attributes: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
        kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
      ]
      CVPixelBufferPoolCreate(kCFAllocatorDefault, nil, attributes as CFDictionary, &pool)
    }
    guard let pool else { return nil }
    var buffer: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &buffer)
    return buffer
  }
}

extension PictureInPicturePlayer: AVPictureInPictureSampleBufferPlaybackDelegate {
  public func pictureInPictureController(
    _ pictureInPictureController: AVPictureInPictureController, setPlaying playing: Bool
  ) {
    guard let video else { return }
    // Answered at once, so the button turns as it is pressed; the engine's playback follows.
    playback = playing ? .playing : .paused
    if let timebase { CMTimebaseSetRate(timebase, rate: playing ? rate : 0) }
    pictureInPictureController.invalidatePlaybackState()
    if playing { video.play() } else { video.pause() }
  }

  public func pictureInPictureControllerTimeRangeForPlayback(
    _ pictureInPictureController: AVPictureInPictureController
  ) -> CMTimeRange {
    guard duration.isFinite, duration > 0 else {
      // A live stream, or one whose length is not known: no timeline.
      return CMTimeRange(start: .negativeInfinity, duration: .positiveInfinity)
    }
    return CMTimeRange(start: .zero, duration: CMTime(seconds: duration, preferredTimescale: 600))
  }

  public func pictureInPictureControllerIsPlaybackPaused(
    _ pictureInPictureController: AVPictureInPictureController
  ) -> Bool {
    playback != .playing
  }

  public func pictureInPictureController(
    _ pictureInPictureController: AVPictureInPictureController,
    didTransitionToRenderSize newRenderSize: CMVideoDimensions
  ) {
    say("render size \(newRenderSize.width)x\(newRenderSize.height)")
  }

  public func pictureInPictureController(
    _ pictureInPictureController: AVPictureInPictureController, skipByInterval skipInterval: CMTime,
    completion completionHandler: @escaping () -> Void
  ) {
    let now = timebase.map { CMTimebaseGetTime($0).seconds } ?? position
    let to = max(0, now + skipInterval.seconds)
    video?.seek(to: duration.isFinite && duration > 0 ? min(to, duration) : to)
    completionHandler()
  }
}

extension PictureInPicturePlayer: AVPictureInPictureControllerDelegate {
  public func pictureInPictureController(
    _ pictureInPictureController: AVPictureInPictureController,
    restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) ->
      Void
  ) {
    returning = true
    completionHandler(true)
  }

  public func pictureInPictureControllerDidStartPictureInPicture(
    _ pictureInPictureController: AVPictureInPictureController
  ) {
    say("active")
    guard pictureInPictureController === controller else {
      if retiring.contains(where: { $0 === pictureInPictureController }) {
        say("stopping retired controller")
        pictureInPictureController.stopPictureInPicture()
      }
      return
    }
    fill()
  }

  public func pictureInPictureControllerDidStopPictureInPicture(
    _ pictureInPictureController: AVPictureInPictureController
  ) {
    say("stopped, returning \(returning)")
    if let index = retiring.firstIndex(where: { $0 === pictureInPictureController }) {
      retiring.remove(at: index)
      pictureInPictureController.delegate = nil
      return
    }
    guard pictureInPictureController === controller, let video else { return }
    let returning = self.returning
    end()
    if returning { video.returnToPage() } else { video.close() }
  }

  public func pictureInPictureController(
    _ pictureInPictureController: AVPictureInPictureController,
    failedToStartPictureInPictureWithError error: Error
  ) {
    say("failed \(error)")
    if let index = retiring.firstIndex(where: { $0 === pictureInPictureController }) {
      retiring.remove(at: index)
      pictureInPictureController.delegate = nil
      return
    }
    guard pictureInPictureController === controller, let video else { return }
    FileHandle.standardError.write(Data("Picture in Picture did not start: \(error)\n".utf8))
    end()
    video.close()
  }
}
