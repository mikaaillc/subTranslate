import Foundation
import UIKit
import Vision
import CoreImage

final class NativeVisionOCR {
    // CPU-only CoreImage context (vImage/Accelerate): zero Metal GPU lock contention with
    // WebRTC VideoToolbox H.264 decoding and zero GPU/Vision cross-thread deadlocks!
    private let ciContext = CIContext(options: [
        .useSoftwareRenderer: true,
        .cacheIntermediates: false,
    ])

    private let plateRegex = try? NSRegularExpression(pattern: #"^[A-Za-z0-9_~-]{1,4}\s*[0-9][A-Za-z0-9_~-]{1,5}$"#)

    func recognize(
        imageBase64: String,
        mode: String,
        boostContrast: Bool,
        region: String = "subtitle"
    ) -> (text: String, confidence: Float, ms: Int) {
        return autoreleasepool {
            let start = CFAbsoluteTimeGetCurrent()
            let rawB64: String
            if let comma = imageBase64.firstIndex(of: ",") {
                rawB64 = String(imageBase64[imageBase64.index(after: comma)...])
            } else {
                rawB64 = imageBase64
            }

            guard let data = Data(base64Encoded: rawB64, options: .ignoreUnknownCharacters),
                  let uiImage = UIImage(data: data),
                  let rawCG = uiImage.cgImage else {
                return ("", 0, 0)
            }

            let isSubtitle = (region == "subtitle")
            let cgImage = preprocess(rawCG, boostContrast: boostContrast, isSubtitle: isSubtitle)
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = (mode == "fast") ? .fast : .accurate
            request.usesLanguageCorrection = true
            request.recognitionLanguages = ["en-US"]
            // Prevent Apple Vision's autocorrect from censoring or lowering confidence on GTA slang & short words!
            request.customWords = [
                "Fuck", "Fuck!", "Fuckin'", "Fucking", "Motherfucker", "Shit", "Shit!", "Bullshit",
                "Bitch", "Bitch!", "Asshole", "Asshat", "Assclown", "Damn", "Damn!", "Goddamn",
                "Nah", "Huh", "C'mon", "Gonna", "Gotta", "Wanna", "Y'all", "Bro", "Dude",
                "Jason", "Lucia", "Cal", "Brian", "Boobie", "Dre", "Tomas", "Kenton",
                "Leonida", "Vice City", "Grassrivers", "Gellhorn", "Ambrosia", "Kalaga", "Meteorite",
            ]
            // Tall extra boxes (e.g. phone screen or menus) contain smaller text relative to box height!
            // At 720p inside the widened 18% subtitle band, 2-line dialogue needs 0.018 minimum height.
            request.minimumTextHeight = isSubtitle ? 0.018 : 0.012

            let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
            do {
                try handler.perform([request])
            } catch {
                return ("", 0, Int((CFAbsoluteTimeGetCurrent() - start) * 1000))
            }

            guard let results = request.results, !results.isEmpty else {
                return ("", 0, Int((CFAbsoluteTimeGetCurrent() - start) * 1000))
            }

            struct Candidate {
                let text: String
                let conf: Float
                let box: CGRect
            }

            var candidates: [Candidate] = []

            for obs in results {
                let minConf: Float = 0.24
                guard let top = obs.topCandidates(1).first, top.confidence >= minConf else { continue }
                let cleaned = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
                if cleaned.isEmpty { continue }

                if isSubtitle {
                    // 1. Reject tilted 3D world-space signs & car plates using REAL PIXEL aspect ratio!
                    //    (Previously normalized dy/dx on a 6.9:1 subtitle strip rejected flat subtitles with >0.45° jitter!)
                    let pxDx = max(8.0, abs(obs.topRight.x - obs.topLeft.x) * CGFloat(cgImage.width))
                    let pxDy = abs(obs.topRight.y - obs.topLeft.y) * CGFloat(cgImage.height)
                    if (pxDy / pxDx) > 0.11 { continue }

                    // 2. Reject ALL-CAPS world signs ("CAUTION WIDE TURNS", "VAPID", "ORDER NECKLACI")
                    //    BUT ALWAYS ALLOW emphatic shouts ending with '!' or '?' (e.g. "FUCK!", "SHIT!", "STOP!", "WHAT?!")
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

                    // 3. Reject short license plate tokens ("J26 487", "J26_187", "4B7", "482", "68H")
                    if cleaned.count <= 10 && digitCount >= 1 {
                        if letterCount <= 4 && lowerCount <= 1 { continue }
                        if let re = plateRegex,
                           re.firstMatch(in: cleaned, range: NSRange(cleaned.startIndex..<cleaned.endIndex, in: cleaned)) != nil {
                            continue
                        }
                    }

                    // 4. Reject far-edge ALL-CAPS button prompts ("RUN", "MAYB", "EXIT"), never mixed-case dialogue
                    let box = obs.boundingBox
                    if lowerCount == 0 && !isShout && cleaned.count <= 10 && (box.maxX < 0.08 || box.minX > 0.92) {
                        continue
                    }
                }

                candidates.append(Candidate(text: cleaned, conf: top.confidence, box: obs.boundingBox))
            }

            if candidates.isEmpty {
                return ("", 0, Int((CFAbsoluteTimeGetCurrent() - start) * 1000))
            }

            // 5. Reject extreme font-height outliers while keeping shorter 2nd stacked subtitle rows intact
            if isSubtitle && candidates.count >= 2 {
                let heights = candidates.map { $0.box.height }.sorted()
                let medianH = heights[heights.count / 2]
                let filtered = candidates.filter { c in
                    c.box.height >= medianH * 0.32 && c.box.height <= medianH * 2.80
                }
                if !filtered.isEmpty {
                    candidates = filtered
                }
            }

            let medianH: CGFloat = {
                let hs = candidates.map { $0.box.height }.sorted()
                return hs.isEmpty ? 0.10 : hs[hs.count / 2]
            }()
            let rowTol: CGFloat = isSubtitle ? max(0.055, medianH * 0.55) : 0.025

            let sorted = candidates.sorted { lhs, rhs in
                let yDiff = abs(lhs.box.midY - rhs.box.midY)
                if yDiff > rowTol { return lhs.box.midY > rhs.box.midY }
                return lhs.box.minX < rhs.box.minX
            }

            // Preserve line breaks between vertically separated rows (crucial for GTA 6 stacked 2-speaker subtitles
            // like Row 1 "Lucia: ..." + Row 2 "Jason: ...", as well as phone messages & menus!)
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

            let confSum = sorted.reduce(Float(0)) { $0 + $1.conf }
            let avgConf: Float = sorted.isEmpty ? 0 : confSum / Float(sorted.count)
            let ms = Int((CFAbsoluteTimeGetCurrent() - start) * 1000)
            return (joined, avgConf, ms)
        }
    }

    private func preprocess(_ cgImage: CGImage, boostContrast: Bool, isSubtitle: Bool) -> CGImage {
        var ciImage = CIImage(cgImage: cgImage)
        // Upscale small subtitle strips or compact extra boxes for razor-sharp Vision reading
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
        guard let outCG = ciContext.createCGImage(ciImage, from: ciImage.extent) else {
            return cgImage
        }
        return outCG
    }
}
