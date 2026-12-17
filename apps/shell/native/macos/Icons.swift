import AppKit

// What either page engine shares of how a page's icon is found and drawn, and of what the app says it
// uses a permission for: WebKit's pages and Chromium's each import this module, never each other.

// MARK: - Icon

/// The addresses a page's icon may be at, the likeliest first: what it declares, the one nearest the
/// size the sidebar draws before the others, then the icon it made for a home screen, then
/// `/favicon.ico`, where a site that declares none keeps one.
public let iconCandidates = """
  const wanted = 32
  const size = (link) => {
    const sizes = (link.getAttribute('sizes') || '').toLowerCase()
    if (sizes === 'any') return wanted
    return Math.max(0, ...sizes.split(/\\s+/).map((each) => parseInt(each, 10) || 0))
  }
  const rank = (link) => {
    const touch = !/(^|\\s)icon(\\s|$)/i.test(link.rel)
    const across = size(link)
    return (touch ? 4000 : 0) + (across === 0 ? 1000 : across >= wanted ? across - wanted : 2000 - across)
  }
  const links = [...document.querySelectorAll(
    'link[rel~="icon" i][href], link[rel~="apple-touch-icon" i][href], link[rel~="apple-touch-icon-precomposed" i][href]'
  )].map((link, index) => ({ link, index })).sort((a, b) => rank(a.link) - rank(b.link) || a.index - b.index)
  const found = []
  for (const { link } of links) {
    let src = null
    try { src = new URL(link.href, document.baseURI) } catch {}
    if (src && ['http:', 'https:', 'data:'].includes(src.protocol) && !found.includes(src.href)) found.push(src.href)
  }
  if (/^https?:$/.test(location.protocol)) found.push(location.origin + '/favicon.ico')
  return found.slice(0, 5)
  """

/// Each icon address already fetched, as the picture the sidebar draws, or `nil` for one that gave
/// none. Forgotten whole once it is large: a site's icon is asked for again on its next page.
private var fetchedIcons = [String: String?]()

/// The longest icon read, how long one is waited for, and the largest picture decoded, each way.
private let iconLimit = 2_000_000
private let iconWait: TimeInterval = 10
private let iconSide = 4096
/// The longest drawing (SVG) read: ImageIO does not read one, so AppKit draws it whole.
private let iconVectorLimit = 256 << 10

/// Icons fetched apart from every profile: no cookies go with one, nothing of it is kept on disk,
/// and an answer that is not a picture, or is too long, is dropped as it arrives.
private final class IconLoads: NSObject, URLSessionDataDelegate {
  private struct Load {
    let done: (String?) -> Void
    var data = Data()
  }
  /// Read and written on the session's own queue only.
  private var loads = [Int: Load]()

  /// Fetches `url`, answering on the main thread with its picture or `nil`.
  func fetch(_ url: URL, _ done: @escaping (String?) -> Void) {
    var request = URLRequest(url: url)
    request.httpShouldHandleCookies = false
    let task = session.dataTask(with: request)
    session.delegateQueue.addOperation {
      self.loads[task.taskIdentifier] = Load(done: done)
      task.resume()
    }
  }
  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    let ok = (response as? HTTPURLResponse).map { (200..<300).contains($0.statusCode) } ?? false
    completionHandler(ok && response.expectedContentLength <= Int64(iconLimit) ? .allow : .cancel)
  }
  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard var load = loads[dataTask.taskIdentifier] else { return }
    // A length the server did not say, or lied about.
    if load.data.count + data.count > iconLimit {
      load.data = Data()
      loads[dataTask.taskIdentifier] = load
      dataTask.cancel()
      return
    }
    load.data.append(data)
    loads[dataTask.taskIdentifier] = load
  }
  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let load = loads.removeValue(forKey: task.taskIdentifier) else { return }
    let picture = error == nil ? iconPicture(load.data) : nil
    DispatchQueue.main.async { load.done(picture) }
  }
  /// A redirect stays on the web.
  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    let scheme = request.url?.scheme?.lowercased()
    completionHandler(scheme == "http" || scheme == "https" ? request : nil)
  }

  lazy var session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieAcceptPolicy = .never
    config.httpShouldSetCookies = false
    config.urlCache = nil
    config.timeoutIntervalForRequest = iconWait
    config.timeoutIntervalForResource = iconWait
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    return URLSession(configuration: config, delegate: self, delegateQueue: queue)
  }()
}
private let iconLoads = IconLoads()

/// A 32 pixel PNG `data:` address of what `draw` puts in a 32 pixel square.
private func iconPng(_ draw: (CGContext) -> Void) -> String? {
  guard let space = CGColorSpace(name: CGColorSpace.sRGB),
    let context = CGContext(
      data: nil, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 0, space: space,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { return nil }
  context.interpolationQuality = .high
  draw(context)
  guard let image = context.makeImage(),
    let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
    png.count < 24_000
  else { return nil }
  return "data:image/png;base64," + png.base64EncodedString()
}

/// The image as a 32 pixel PNG `data:` address, or `nil` if it is no image. Off the main thread:
/// a picture is decoded only at the size drawn, and only when it says it is no larger than
/// `iconSide` each way, so a page cannot name an icon that costs more than an icon.
private func iconPicture(_ data: Data) -> String? {
  let unread = [kCGImageSourceShouldCache: false] as CFDictionary
  if let source = CGImageSourceCreateWithData(data as CFData, unread), CGImageSourceGetType(source) != nil {
    // The frame nearest the size drawn, and no larger than allowed: an `.ico` holds several.
    var best: (index: Int, side: Int)?
    for index in 0..<min(CGImageSourceGetCount(source), 16) {
      guard
        let properties = CGImageSourceCopyPropertiesAtIndex(source, index, unread) as? [CFString: Any],
        let width = properties[kCGImagePropertyPixelWidth] as? Int,
        let height = properties[kCGImagePropertyPixelHeight] as? Int,
        width > 0, height > 0, width <= iconSide, height <= iconSide
      else { continue }
      let side = max(width, height)
      let rank = { (side: Int) in side >= 32 ? side - 32 : 10_000 - side }
      if best.map({ rank(side) < rank($0.side) }) ?? true { best = (index, side) }
    }
    guard let best else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: false,
      kCGImageSourceThumbnailMaxPixelSize: 32,
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, best.index, options as CFDictionary)
    else { return nil }
    return iconPng { $0.draw(image, in: CGRect(x: 0, y: 0, width: 32, height: 32)) }
  }
  // A drawing (SVG), which only AppKit reads: a short one, and only what starts as markup.
  guard data.count <= iconVectorLimit,
    data.first(where: { !($0 == 0x20 || (0x09...0x0d).contains($0)) }) == UInt8(ascii: "<"),
    let image = NSImage(data: data), image.isValid
  else { return nil }
  return iconPng { context in
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    NSGraphicsContext.current?.imageInterpolation = .high
    image.draw(in: NSRect(x: 0, y: 0, width: 32, height: 32), from: .zero, operation: .copy, fraction: 1)
    NSGraphicsContext.restoreGraphicsState()
  }
}

/// The bytes a `data:` address holds. Read here and not through `URL`: a page's address may hold a
/// bare space or quote, and `URL(string:)` then escapes the whole of it again, `%` signs included.
private func dataBytes(_ address: String) -> Data? {
  guard let comma = address.firstIndex(of: ",") else { return nil }
  let head = address[address.index(address.startIndex, offsetBy: 5)..<comma].lowercased()
  var bytes = [UInt8]()
  var rest = address.utf8[address.index(after: comma)...].makeIterator()
  let hex = { (byte: UInt8?) in byte.flatMap { UInt8(String(UnicodeScalar($0)), radix: 16) } }
  while let byte = rest.next() {
    guard byte == UInt8(ascii: "%") else {
      bytes.append(byte)
      continue
    }
    guard let high = hex(rest.next()), let low = hex(rest.next()) else { return nil }
    bytes.append(high << 4 | low)
  }
  guard head.hasSuffix(";base64") else { return Data(bytes) }
  return Data(base64Encoded: Data(bytes), options: .ignoreUnknownCharacters)
}

/// The first of `candidates` that is an image, as the sidebar draws it; `nil` when none is.
public func fetchIcon(_ candidates: [String], _ done: @escaping (String?) -> Void) {
  guard let first = candidates.first else { return done(nil) }
  let rest = Array(candidates.dropFirst())
  if let known = fetchedIcons[first] {
    if let known { return done(known) }
    return fetchIcon(rest, done)
  }
  let settle = { (picture: String?) in
    if fetchedIcons.count > 400 { fetchedIcons.removeAll() }
    fetchedIcons[first] = .some(picture)
    if let picture { done(picture) } else { fetchIcon(rest, done) }
  }
  // A `data:` address is its own bytes, decoded off the main thread as a fetched icon is.
  if first.lowercased().hasPrefix("data:") {
    DispatchQueue.global(qos: .utility).async {
      let picture = dataBytes(first).flatMap(iconPicture)
      DispatchQueue.main.async { settle(picture) }
    }
    return
  }
  guard let url = URL(string: first), ["http", "https"].contains(url.scheme?.lowercased() ?? "")
  else { return settle(nil) }
  iconLoads.fetch(url, settle)
}

// MARK: - Permissions

/// What the app must say it uses each for (its `Info.plist`), without which macOS refuses it to Bark
/// whatever the person answers: a bare executable says nothing, so nobody is asked.
private let usageDescriptions: [String: [String]] = [
  "Camera": ["NSCameraUsageDescription"],
  "Microphone": ["NSMicrophoneUsageDescription"],
  "Location": ["NSLocationWhenInUseUsageDescription", "NSLocationUsageDescription"],
  "LocalNetwork": ["NSLocalNetworkUsageDescription"],
]

public func described(_ permission: String) -> Bool {
  (usageDescriptions[permission] ?? []).contains {
    Bundle.main.object(forInfoDictionaryKey: $0) is String
  }
}
