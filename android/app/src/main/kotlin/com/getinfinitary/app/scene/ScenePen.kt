package com.getinfinitary.app.scene

import android.graphics.Bitmap
import android.graphics.BlendMode
import android.graphics.BlurMaskFilter
import android.graphics.Canvas
import android.graphics.DashPathEffect
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * What the scene's painters draw through, as the iPhone's `ScenePen`: the same drawing reaches the graphics chip through
 * a `PenBatch`, or an `android.graphics.Canvas`, the reference the chip's pictures are measured against. A pen carries
 * its own transform, opacity and blend; `copy()` stands in for Swift's value copy, so a painter that changes a copy
 * leaves the pen it was given as it was.
 */
class ScenePen private constructor(
    private val surface: Surface,
    /** Device pixels per point, which only the blurred layer reads to choose its own resolution. */
    val scale: Double,
    private val glow: GlowQuality,
) {
    private sealed interface Surface {
        val device: Affine

        class OnCanvas(val canvas: Canvas, override val device: Affine) : Surface

        class OnBatch(val batch: PenBatch, val target: Int, override val device: Affine) : Surface
    }

    var opacity = 1.0
    var blend = PenBlend.NORMAL
    var transform = Affine.IDENTITY
        private set

    /** The Gaussian spread, in device pixels, a Lean glow softens every shape's edge by; 0 draws edges crisp. */
    private var soften = 0.0

    /** A pen that paints into `canvas`, drawing top down in points, `scale` pixels to the point. */
    constructor(canvas: Canvas, scale: Double, glow: GlowQuality = GlowQuality.FULL) :
        this(Surface.OnCanvas(canvas, Affine.scale(scale, scale)), max(1.0, scale), glow)

    /** A pen that records into `batch`'s frame, drawing top down in points at the batch's scale. */
    constructor(batch: PenBatch) :
        this(Surface.OnBatch(batch, 0, Affine.scale(batch.scale, batch.scale)), max(1.0, batch.scale), batch.glow)

    fun copy(): ScenePen = ScenePen(surface, scale, glow).also {
        it.opacity = opacity; it.blend = blend; it.transform = transform; it.soften = soften
    }

    fun translateBy(x: Double, y: Double) { transform = transform.translatedBy(x, y) }

    fun scaleBy(x: Double, y: Double) { transform = transform.scaledBy(x, y) }

    fun fill(path: PenPath, shading: Shading) {
        if (opacity <= 0) return
        val m = transform.concatenating(surface.device)
        when (val s = surface) {
            is Surface.OnBatch -> s.batch.fill(path, shading, opacity, blend, m, s.target, soften)
            is Surface.OnCanvas -> paintOnCanvas(s.canvas, m, path, shading, null)
        }
    }

    fun stroke(path: PenPath, shading: Shading, lineWidth: Double = 1.0) = stroke(path, shading, StrokeStyle(lineWidth))

    fun stroke(path: PenPath, shading: Shading, style: StrokeStyle) {
        if (opacity <= 0) return
        val m = transform.concatenating(surface.device)
        when (val s = surface) {
            is Surface.OnBatch -> s.batch.stroke(path, shading, style, opacity, blend, m, s.target, soften)
            is Surface.OnCanvas -> paintOnCanvas(s.canvas, m, path, shading, style)
        }
    }

    /**
     * SwiftUI's blurred layer: `draw` paints into its own transparent layer over `bounds` (in this pen's space), which
     * is blurred as `.blur(radius:)` blurs (a Gaussian whose deviation is half the radius) and laid over this pen at
     * `layerOpacity`. Light blurs the layer at half the resolution; Lean draws no layer, softening each shape instead.
     */
    fun blurredLayer(bounds: Rect, radius: Double, layerOpacity: Double, draw: (ScenePen) -> Unit) {
        if (opacity * layerOpacity <= 0 || radius <= 0) return
        val sigma = radius / 2
        if (glow == GlowQuality.LEAN) {
            val inner = copy()
            inner.opacity *= layerOpacity
            inner.soften = sigma * transform.concatenating(surface.device).evenScale
            draw(inner)
            return
        }
        val outer = bounds.insetBy(-3 * sigma, -3 * sigma)
        // A wide blur needs no more pixels than one point each; a narrow one keeps the screen's resolution.
        val resolution = min(scale, max(1.0, 3 / sigma)) * if (glow == GlowQuality.LIGHT) 0.5 else 1.0
        val width = ceil(outer.width * resolution).toInt()
        val height = ceil(outer.height * resolution).toInt()
        // Three box passes approximate the Gaussian: each pass's variance is (w² - 1) / 12.
        var box = sqrt(4 * sigma * resolution * sigma * resolution + 1).roundToInt()
        if (box % 2 == 0) box += 1
        if (width <= 0 || height <= 0) return
        val inside = Affine.translation(-outer.minX, -outer.minY).concatenating(Affine.scale(resolution, resolution))
        when (val s = surface) {
            is Surface.OnBatch -> {
                // The graphics chip draws the layer into a texture of its own, blurs it with the same three box passes
                // and lays it over this target, stretched over the same rectangle.
                val layer = s.batch.addLayer(width, height, if (box > 1) box / 2 else 0)
                val inner = ScenePen(Surface.OnBatch(s.batch, layer, inside), max(1.0, resolution), glow)
                draw(inner)
                s.batch.lay(layer, outer, opacity * layerOpacity, blend, transform.concatenating(s.device), s.target)
            }
            is Surface.OnCanvas -> {
                val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                val inner = ScenePen(Surface.OnCanvas(Canvas(bitmap), inside), max(1.0, resolution), glow)
                draw(inner)
                if (box > 1) boxBlur(bitmap, box / 2)
                val m = transform.concatenating(s.device)
                s.canvas.save()
                s.canvas.concat(m.matrix())
                val paint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG)
                paint.alpha = alphaByte(opacity * layerOpacity)
                if (blend == PenBlend.ADDITIVE) paint.blendMode = BlendMode.PLUS
                s.canvas.drawBitmap(bitmap, null, RectF(outer.minX.toFloat(), outer.minY.toFloat(), outer.maxX.toFloat(), outer.maxY.toFloat()), paint)
                s.canvas.restore()
                bitmap.recycle()
            }
        }
    }

    private fun paintOnCanvas(canvas: Canvas, m: Affine, path: PenPath, shading: Shading, style: StrokeStyle?) {
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        if (style == null) {
            paint.style = Paint.Style.FILL
        } else {
            paint.style = Paint.Style.STROKE
            paint.strokeWidth = style.lineWidth.toFloat()
            paint.strokeCap = when (style.lineCap) { LineCap.BUTT -> Paint.Cap.BUTT; LineCap.ROUND -> Paint.Cap.ROUND; LineCap.SQUARE -> Paint.Cap.SQUARE }
            paint.strokeJoin = when (style.lineJoin) { LineJoin.MITER -> Paint.Join.MITER; LineJoin.ROUND -> Paint.Join.ROUND; LineJoin.BEVEL -> Paint.Join.BEVEL }
            paint.strokeMiter = style.miterLimit.toFloat()
            if (style.dash.isNotEmpty()) {
                // Android needs an even count; Core Graphics repeats an odd pattern, which doubling it matches.
                val dash = if (style.dash.size % 2 == 0) style.dash else style.dash + style.dash
                paint.pathEffect = DashPathEffect(dash.map { it.toFloat() }.toFloatArray(), style.dashPhase.toFloat())
            }
        }
        when (shading) {
            is Shading.Color -> {
                paint.color = shading.color.argb
                paint.alpha = alphaByte(shading.color.alpha.coerceIn(0.0, 1.0) * opacity)
            }
            is Shading.Radial -> {
                paint.shader = radial(shading)
                paint.alpha = alphaByte(opacity)
            }
            is Shading.Linear -> {
                val g = shading.gradient
                val from = shading.startPoint; val to = shading.endPoint
                paint.shader = if (from == to) null else LinearGradient(
                    from.x.toFloat(), from.y.toFloat(), to.x.toFloat(), to.y.toFloat(),
                    g.stops.map { it.color.argb }.toIntArray(), g.stops.map { it.location.toFloat() }.toFloatArray(), Shader.TileMode.CLAMP,
                )
                if (paint.shader == null) paint.color = g.stops.last().color.argb
                paint.alpha = alphaByte(opacity)
            }
        }
        if (blend == PenBlend.ADDITIVE) paint.blendMode = BlendMode.PLUS
        if (soften > 0) {
            // Skia turns a mask radius into a deviation of 0.57735 r + 0.5; this asks for the deviation the glow needs.
            paint.maskFilter = BlurMaskFilter(max(0.5f, ((soften - 0.5) / 0.57735).toFloat()), BlurMaskFilter.Blur.NORMAL)
        }
        canvas.save()
        canvas.concat(m.matrix())
        canvas.drawPath(path.androidPath(), paint)
        canvas.restore()
    }

    companion object {
        fun alphaByte(value: Double) = (value.coerceIn(0.0, 1.0) * 255 + 0.5).toInt()

        /**
         * Core Graphics' concentric radial gradient from `startRadius` to `endRadius`, clamped past both ends; Android's
         * starts at the centre, so the stops move outward and the first colour holds inside the start radius.
         */
        private fun radial(s: Shading.Radial): Shader? {
            val stops = s.gradient.stops
            val r1 = s.endRadius; val r0 = s.startRadius
            if (r1 <= 0) return null
            val colors = ArrayList<Int>(); val positions = ArrayList<Float>()
            if (r0 > 0) { colors += stops.first().color.argb; positions += 0f }
            for (stop in stops) {
                colors += stop.color.argb
                positions += ((r0 + stop.location * (r1 - r0)) / r1).toFloat().coerceIn(0f, 1f)
            }
            return RadialGradient(s.center.x.toFloat(), s.center.y.toFloat(), r1.toFloat(), colors.toIntArray(), positions.toFloatArray(), Shader.TileMode.CLAMP)
        }

        /**
         * Three box passes of half width `half` across and down a premultiplied bitmap, edges extended, as the
         * iPhone's `vImageBoxConvolve` passes run with `kvImageEdgeExtend`.
         */
        fun boxBlur(bitmap: Bitmap, half: Int) {
            val w = bitmap.width; val h = bitmap.height
            // The bitmap's own bytes are premultiplied R, G, B, A; the blur runs on them as the chip's does.
            val bytes = java.nio.ByteBuffer.allocate(w * h * 4)
            bitmap.copyPixelsToBuffer(bytes)
            val raw = bytes.array()
            val channels = Array(4) { k -> FloatArray(w * h) { i -> (raw[i * 4 + k].toInt() and 0xff) / 255f } }
            val scratch = FloatArray(maxOf(w, h))
            for (pass in 0 until 3) for (c in channels) {
                boxLine(c, w, h, 1, w, half, scratch)
                boxLine(c, h, w, w, 1, half, scratch)
            }
            for (k in 0 until 4) for (i in 0 until w * h) raw[i * 4 + k] = (channels[k][i].coerceIn(0f, 1f) * 255 + 0.5f).toInt().toByte()
            bytes.rewind()
            bitmap.copyPixelsFromBuffer(bytes)
        }

        /** One box pass along `count` lines of `length` samples, `step` apart within a line and `stride` between lines. */
        private fun boxLine(c: FloatArray, length: Int, count: Int, step: Int, stride: Int, half: Int, scratch: FloatArray) {
            val size = 2 * half + 1
            for (line in 0 until count) {
                val base = line * stride
                fun at(i: Int) = c[base + i.coerceIn(0, length - 1) * step]
                var sum = 0f
                for (i in -half..half) sum += at(i)
                for (i in 0 until length) {
                    scratch[i] = sum / size
                    sum += at(i + half + 1) - at(i - half)
                }
                for (i in 0 until length) c[base + i * step] = scratch[i]
            }
        }
    }
}

fun Affine.matrix(): Matrix = Matrix().also {
    it.setValues(floatArrayOf(a.toFloat(), c.toFloat(), tx.toFloat(), b.toFloat(), d.toFloat(), ty.toFloat(), 0f, 0f, 1f))
}

fun PenPath.androidPath(): Path {
    val path = Path()
    for (e in elements) when (e) {
        is PathElement.Move -> path.moveTo(e.to.x.toFloat(), e.to.y.toFloat())
        is PathElement.Line -> path.lineTo(e.to.x.toFloat(), e.to.y.toFloat())
        is PathElement.Quad -> path.quadTo(e.control.x.toFloat(), e.control.y.toFloat(), e.to.x.toFloat(), e.to.y.toFloat())
        is PathElement.Curve -> path.cubicTo(
            e.control1.x.toFloat(), e.control1.y.toFloat(), e.control2.x.toFloat(), e.control2.y.toFloat(), e.to.x.toFloat(), e.to.y.toFloat(),
        )
        PathElement.Close -> path.close()
    }
    return path
}
