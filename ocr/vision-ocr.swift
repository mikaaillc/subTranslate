import Foundation
import AppKit
import Vision
import CoreImage

struct OCRRequest: Decodable {
    let id: Int
    let imageBase64: String
    let mode: String? // "fast" or "accurate"
    let boostContrast: Bool?
    let region: String? // "subtitle" | "objective" | "phone"
}

struct OCRLine: Encodable {
    let text: String
    let confidence: Float
    let y: CGFloat
}

struct OCRResponse: Encodable {
    let id: Int
    let text: String
    let lines: [OCRLine]
    let confidence: Float
    let ms: Double
    let error: String?
}

let ciContext = CIContext(options: [
    .useSoftwareRenderer: true,
    .cacheIntermediates: false,
])

let plateRegex = try? NSRegularExpression(pattern: #"^[A-Za-z0-9_~-]{1,4}\s*[0-9][A-Za-z0-9_~-]{1,5}$"#)

func preprocessImage(_ cgImage: CGImage, boostContrast: Bool, isSubtitle: Bool) -> CGImage {
    var ciImage = CIImage(cgImage: cgImage)
    let maxUpH = isSubtitle ? 180 : 300
    if cgImage.height < maxUpH, let scaleFilter = CIFilter(name: "CILanczosScaleTransform") {
        scaleFilter.setValue(ciImage, forKey: kCIInputImageKey)
        scaleFilter.setValue(isSubtitle ? 2.0 : 1.5, forKey: kCIInputScaleKey)
        scaleFilter.setValue(1.0, forKey: kCIInputAspectRatioKey)
        if let scaled = scaleFilter.outputImage {
            ciImage = scaled
        }
    }
    if boostContrast, let sharpen = CIFilter(name: "CIUnsharpMask") {
        sharpen.setValue(ciImage, forKey: kCIInputImageKey)
        sharpen.setValue(1.4, forKey: kCIInputRadiusKey)
        sharpen.setValue(0.65, forKey: kCIInputIntensityKey)
        if let sharp = sharpen.outputImage {
            ciImage = sharp
        }
    }
    guard let result = ciContext.createCGImage(ciImage, from: ciImage.extent) else {
        return cgImage
    }
    return result
}

func runOCR(imageData: Data, mode: String, boostContrast: Bool, region: String) -> (String, [OCRLine], Float, String?) {
    guard let nsImage = NSImage(data: imageData) else {
        return ("", [], 0, "Invalid image data")
    }
    var rect = NSRect(origin: .zero, size: nsImage.size)
    guard let rawCG = nsImage.cgImage(forProposedRect: &rect, context: nil, hints: nil) else {
        return ("", [], 0, "Failed to extract CGImage")
    }

    let isSubtitle = (region == "subtitle")
    let cgImage = preprocessImage(rawCG, boostContrast: boostContrast, isSubtitle: isSubtitle)
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = (mode == "fast") ? .fast : .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["en-US"]
    request.customWords = [
        "Fuck", "Fuck!", "Fuckin'", "Fucking", "Motherfucker", "Shit", "Shit!", "Bullshit",
        "Bitch", "Bitch!", "Asshole", "Asshat", "Assclown", "Damn", "Damn!", "Goddamn",
        "Nah", "Huh", "C'mon", "Gonna", "Gotta", "Wanna", "Y'all", "Bro", "Dude",
        "Jason", "Lucia", "Cal", "Brian", "Boobie", "Dre", "Tomas", "Kenton",
        "Leonida", "Vice City", "Grassrivers", "Gellhorn", "Ambrosia", "Kalaga", "Meteorite",
    ]
    request.minimumTextHeight = isSubtitle ? 0.018 : 0.012

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return ("", [], 0, "Vision error: \(error.localizedDescription)")
    }

    guard let observations = request.results, !observations.isEmpty else {
        return ("", [], 0, nil)
    }

    struct Candidate {
        let text: String
        let conf: Float
        let box: CGRect
    }

    var candidates: [Candidate] = []

    for obs in observations {
        guard let candidate = obs.topCandidates(1).first else { continue }
        let cleaned = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        let minConf: Float = 0.24
        if cleaned.isEmpty || candidate.confidence < minConf { continue }

        if isSubtitle {
            // 1. Reject tilted 3D world signs & car plates using real pixel aspect ratio
            let pxDx = max(8.0, abs(obs.topRight.x - obs.topLeft.x) * CGFloat(cgImage.width))
            let pxDy = abs(obs.topRight.y - obs.topLeft.y) * CGFloat(cgImage.height)
            if (pxDy / pxDx) > 0.11 { continue }

            // 2. Reject ALL-CAPS signs / prompts, but ALWAYS ALLOW shouts with '!' or '?' ("FUCK!", "SHIT!", "STOP!")
            var upperCount = 0
            var lowerCount = 0
            var digitCount = 0
            for s in cleaned.unicodeScalars {
                if CharacterSet.uppercaseLetters.contains(s) { upperCount += 1 }
                else if CharacterSet.lowercaseLetters.contains(s) { lowerCount += 1 }
                else if CharacterSet.decimalDigits.contains(s) { digitCount += 1 }
            }
            let letterCount = upperCount + lowerCount
            let isShout = cleaned.hasSuffix("!") || cleaned.hasSuffix("?")
            if !isShout {
                if upperCount >= 4 && lowerCount == 0 { continue }
                if letterCount >= 8 && Double(upperCount) / Double(letterCount) > 0.80 { continue }
            }

            // 3. Reject license plate tokens
            if cleaned.count <= 10 && digitCount >= 1 {
                if letterCount <= 4 && lowerCount <= 1 { continue }
                if let re = plateRegex,
                   re.firstMatch(in: cleaned, range: NSRange(cleaned.startIndex..<cleaned.endIndex, in: cleaned)) != nil {
                    continue
                }
            }

            // 4. Reject far-edge ALL-CAPS button prompts only
            if lowerCount == 0 && !isShout && cleaned.count <= 10 && (obs.boundingBox.maxX < 0.08 || obs.boundingBox.minX > 0.92) {
                continue
            }
        }

        candidates.append(Candidate(text: cleaned, conf: candidate.confidence, box: obs.boundingBox))
    }

    if candidates.isEmpty {
        return ("", [], 0, nil)
    }

    if isSubtitle && candidates.count >= 2 {
        let heights = candidates.map { $0.box.height }.sorted()
        let medianH = heights[heights.count / 2]
        let filtered = candidates.filter { $0.box.height >= medianH * 0.32 && $0.box.height <= medianH * 2.80 }
        if !filtered.isEmpty { candidates = filtered }
    }

    let medianH: CGFloat = {
        let hs = candidates.map { $0.box.height }.sorted()
        return hs.isEmpty ? 0.10 : hs[hs.count / 2]
    }()
    let rowTol: CGFloat = isSubtitle ? max(0.055, medianH * 0.55) : 0.025

    let sorted = candidates.sorted { lhs, rhs in
        let yDiff = abs(lhs.box.midY - rhs.box.midY)
        if yDiff > rowTol {
            return lhs.box.midY > rhs.box.midY
        }
        return lhs.box.minX < rhs.box.minX
    }

    let lines = sorted.map { OCRLine(text: $0.text, confidence: $0.conf, y: $0.box.midY) }
    let totalConf = sorted.reduce(Float(0)) { $0 + $1.conf }
    var rows: [[Candidate]] = []
    for item in sorted {
        if var lastRow = rows.last,
           let anchor = lastRow.first,
           abs(anchor.box.midY - item.box.midY) <= rowTol {
            lastRow.append(item)
            rows[rows.count - 1] = lastRow
        } else {
            rows.append([item])
        }
    }
    let joined = rows
        .map { row in row.sorted { $0.box.minX < $1.box.minX }.map { $0.text }.joined(separator: " ") }
        .joined(separator: "\n")
    let avgConf = lines.isEmpty ? 0 : totalConf / Float(lines.count)
    return (joined, lines, avgConf, nil)
}

let encoder = JSONEncoder()
let decoder = JSONDecoder()

if CommandLine.arguments.count >= 3 && CommandLine.arguments[1] == "--file" {
    let path = CommandLine.arguments[2]
    let start = CFAbsoluteTimeGetCurrent()
    if let data = FileManager.default.contents(atPath: path) {
        let (text, lines, conf, err) = runOCR(imageData: data, mode: "accurate", boostContrast: true, region: "subtitle")
        let ms = (CFAbsoluteTimeGetCurrent() - start) * 1000.0
        let resp = OCRResponse(id: 0, text: text, lines: lines, confidence: conf, ms: ms, error: err)
        if let out = try? encoder.encode(resp), let str = String(data: out, encoding: .utf8) {
            print(str)
        }
    } else {
        fputs("File not found: \(path)\n", stderr)
        exit(1)
    }
    exit(0)
}

setbuf(stdout, nil)
while let line = readLine(strippingNewline: true) {
    if line.isEmpty { continue }
    autoreleasepool {
        let start = CFAbsoluteTimeGetCurrent()
        guard let lineData = line.data(using: .utf8),
              let req = try? decoder.decode(OCRRequest.self, from: lineData) else {
            let errResp = OCRResponse(id: -1, text: "", lines: [], confidence: 0, ms: 0, error: "Invalid JSON request")
            if let out = try? encoder.encode(errResp), let str = String(data: out, encoding: .utf8) {
                print(str)
            }
            return
        }

        let b64: String
        if let commaIdx = req.imageBase64.firstIndex(of: ",") {
            b64 = String(req.imageBase64[req.imageBase64.index(after: commaIdx)...])
        } else {
            b64 = req.imageBase64
        }

        guard let imageData = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else {
            let ms = (CFAbsoluteTimeGetCurrent() - start) * 1000.0
            let errResp = OCRResponse(id: req.id, text: "", lines: [], confidence: 0, ms: ms, error: "Invalid base64")
            if let out = try? encoder.encode(errResp), let str = String(data: out, encoding: .utf8) {
                print(str)
            }
            return
        }

        let (text, lines, conf, err) = runOCR(
            imageData: imageData,
            mode: req.mode ?? "accurate",
            boostContrast: req.boostContrast ?? true,
            region: req.region ?? "subtitle"
        )
        let ms = (CFAbsoluteTimeGetCurrent() - start) * 1000.0
        let resp = OCRResponse(id: req.id, text: text, lines: lines, confidence: conf, ms: ms, error: err)
        if let out = try? encoder.encode(resp), let str = String(data: out, encoding: .utf8) {
            print(str)
        }
    }
}
