// icotool：把单尺寸 ICO（DIB 或 PNG 内嵌）转成 Windows 标准多尺寸 ICO。
// 仅构建期使用，不进入 exe。
//
//	go run ./build/icotool -in build/icon/src.ico -out build/icon/deepseek.ico -preview build/icon/preview.png
package main

import (
	"bytes"
	"encoding/binary"
	"flag"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
)

var sizes = []int{16, 24, 32, 48, 64, 128, 256}

func main() {
	in := flag.String("in", "build/icon/src.ico", "源 ico")
	out := flag.String("out", "build/icon/deepseek.ico", "输出 ico")
	preview := flag.String("preview", "", "可选：输出 256px 预览 png")
	flag.Parse()

	raw, err := os.ReadFile(*in)
	if err != nil {
		fatal(err)
	}
	src, err := decodeICO(raw)
	if err != nil {
		fatal(err)
	}
	fmt.Printf("source: %dx%d\n", src.Bounds().Dx(), src.Bounds().Dy())

	type entry struct {
		size int
		data []byte
	}
	var entries []entry
	for _, s := range sizes {
		img := resizeBox(src, s, s)
		var data []byte
		if s >= 256 {
			var buf bytes.Buffer
			if err := png.Encode(&buf, img); err != nil {
				fatal(err)
			}
			data = buf.Bytes()
			if *preview != "" {
				if err := os.WriteFile(*preview, data, 0o644); err != nil {
					fatal(err)
				}
			}
		} else {
			data = encodeDIB(img)
		}
		entries = append(entries, entry{size: s, data: data})
	}

	var buf bytes.Buffer
	binary.Write(&buf, binary.LittleEndian, uint16(0)) // reserved
	binary.Write(&buf, binary.LittleEndian, uint16(1)) // type = icon
	binary.Write(&buf, binary.LittleEndian, uint16(len(entries)))
	offset := 6 + 16*len(entries)
	for _, e := range entries {
		w := byte(e.size)
		if e.size >= 256 {
			w = 0
		}
		buf.Write([]byte{w, w, 0, 0})
		binary.Write(&buf, binary.LittleEndian, uint16(1))
		binary.Write(&buf, binary.LittleEndian, uint16(32))
		binary.Write(&buf, binary.LittleEndian, uint32(len(e.data)))
		binary.Write(&buf, binary.LittleEndian, uint32(offset))
		offset += len(e.data)
	}
	for _, e := range entries {
		buf.Write(e.data)
	}
	if err := os.WriteFile(*out, buf.Bytes(), 0o644); err != nil {
		fatal(err)
	}
	fmt.Printf("wrote %s (%d bytes, %d sizes)\n", *out, buf.Len(), len(entries))
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "icotool:", err)
	os.Exit(1)
}

func decodeICO(data []byte) (*image.NRGBA, error) {
	if len(data) < 6 || binary.LittleEndian.Uint16(data[0:2]) != 0 || binary.LittleEndian.Uint16(data[2:4]) != 1 {
		return nil, fmt.Errorf("not an ico file")
	}
	n := int(binary.LittleEndian.Uint16(data[4:6]))
	if n == 0 {
		return nil, fmt.Errorf("empty ico")
	}
	// 取最大的一张
	best := 0
	bestSize := 0
	for i := 0; i < n; i++ {
		off := 6 + 16*i
		w := int(data[off])
		if w == 0 {
			w = 256
		}
		if w > bestSize {
			bestSize = w
			best = i
		}
	}
	off := 6 + 16*best
	size := int(binary.LittleEndian.Uint32(data[off+8 : off+12]))
	imgOff := int(binary.LittleEndian.Uint32(data[off+12 : off+16]))
	if imgOff+size > len(data) {
		return nil, fmt.Errorf("truncated ico entry")
	}
	blob := data[imgOff : imgOff+size]

	if len(blob) >= 8 && bytes.Equal(blob[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		im, err := png.Decode(bytes.NewReader(blob))
		if err != nil {
			return nil, err
		}
		return toNRGBA(im), nil
	}
	// DIB: BITMAPINFOHEADER(40) + 像素(BGRA, 自下而上) + AND 掩码
	if len(blob) < 40 {
		return nil, fmt.Errorf("bad dib")
	}
	hdrSize := int(binary.LittleEndian.Uint32(blob[0:4]))
	w := int(int32(binary.LittleEndian.Uint32(blob[4:8])))
	h2 := int(int32(binary.LittleEndian.Uint32(blob[8:12])))
	bpp := int(binary.LittleEndian.Uint16(blob[14:16]))
	comp := binary.LittleEndian.Uint32(blob[16:20])
	if bpp != 32 || comp != 0 {
		return nil, fmt.Errorf("unsupported dib: bpp=%d comp=%d", bpp, comp)
	}
	h := h2 / 2
	pixOff := hdrSize
	if len(blob) < pixOff+w*h*4 {
		return nil, fmt.Errorf("truncated dib pixels")
	}
	out := image.NewNRGBA(image.Rect(0, 0, w, h))
	anyAlpha := false
	for y := 0; y < h; y++ {
		srcRow := pixOff + (h-1-y)*w*4
		for x := 0; x < w; x++ {
			b := blob[srcRow+x*4]
			g := blob[srcRow+x*4+1]
			r := blob[srcRow+x*4+2]
			a := blob[srcRow+x*4+3]
			if a != 0 {
				anyAlpha = true
			}
			out.SetNRGBA(x, y, color.NRGBA{R: r, G: g, B: b, A: a})
		}
	}
	if !anyAlpha {
		for i := 3; i < len(out.Pix); i += 4 {
			out.Pix[i] = 255
		}
	}
	return out, nil
}

func toNRGBA(im image.Image) *image.NRGBA {
	b := im.Bounds()
	out := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	for y := 0; y < b.Dy(); y++ {
		for x := 0; x < b.Dx(); x++ {
			out.Set(x, y, color.NRGBAModel.Convert(im.At(b.Min.X+x, b.Min.Y+y)))
		}
	}
	return out
}

// resizeBox 区域平均缩放（预乘 alpha 后插值），缩小时不会锯齿。
func resizeBox(src *image.NRGBA, dw, dh int) *image.NRGBA {
	sw, sh := src.Bounds().Dx(), src.Bounds().Dy()
	out := image.NewNRGBA(image.Rect(0, 0, dw, dh))
	scaleX := float64(sw) / float64(dw)
	scaleY := float64(sh) / float64(dh)
	for dy := 0; dy < dh; dy++ {
		y0 := float64(dy) * scaleY
		y1 := y0 + scaleY
		for dx := 0; dx < dw; dx++ {
			x0 := float64(dx) * scaleX
			x1 := x0 + scaleX
			var sr, sg, sb, sa, wsum float64
			for sy := int(y0); sy < int(y1+0.9999) && sy < sh; sy++ {
				wy := overlap(float64(sy), float64(sy+1), y0, y1)
				if wy <= 0 {
					continue
				}
				for sx := int(x0); sx < int(x1+0.9999) && sx < sw; sx++ {
					wx := overlap(float64(sx), float64(sx+1), x0, x1)
					if wx <= 0 {
						continue
					}
					w := wx * wy
					i := src.PixOffset(sx, sy)
					a := float64(src.Pix[i+3]) / 255
					sr += float64(src.Pix[i]) * a * w
					sg += float64(src.Pix[i+1]) * a * w
					sb += float64(src.Pix[i+2]) * a * w
					sa += a * w
					wsum += w
				}
			}
			if wsum == 0 || sa == 0 {
				continue
			}
			o := out.PixOffset(dx, dy)
			out.Pix[o] = clamp8(sr / sa)
			out.Pix[o+1] = clamp8(sg / sa)
			out.Pix[o+2] = clamp8(sb / sa)
			out.Pix[o+3] = clamp8(sa / wsum * 255)
		}
	}
	return out
}

func overlap(a0, a1, b0, b1 float64) float64 {
	lo := a0
	if b0 > lo {
		lo = b0
	}
	hi := a1
	if b1 < hi {
		hi = b1
	}
	if hi <= lo {
		return 0
	}
	return hi - lo
}

func clamp8(v float64) uint8 {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return uint8(v + 0.5)
}

// encodeDIB 32bpp BGRA 自下而上 + 全 0 AND 掩码（透明由 alpha 通道表达）。
func encodeDIB(img *image.NRGBA) []byte {
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	var buf bytes.Buffer
	binary.Write(&buf, binary.LittleEndian, uint32(40))
	binary.Write(&buf, binary.LittleEndian, int32(w))
	binary.Write(&buf, binary.LittleEndian, int32(h*2))
	binary.Write(&buf, binary.LittleEndian, uint16(1))
	binary.Write(&buf, binary.LittleEndian, uint16(32))
	binary.Write(&buf, binary.LittleEndian, uint32(0))
	binary.Write(&buf, binary.LittleEndian, uint32(w*h*4))
	binary.Write(&buf, binary.LittleEndian, int32(0))
	binary.Write(&buf, binary.LittleEndian, int32(0))
	binary.Write(&buf, binary.LittleEndian, uint32(0))
	binary.Write(&buf, binary.LittleEndian, uint32(0))
	for y := h - 1; y >= 0; y-- {
		for x := 0; x < w; x++ {
			o := img.PixOffset(x, y)
			buf.Write([]byte{img.Pix[o+2], img.Pix[o+1], img.Pix[o], img.Pix[o+3]})
		}
	}
	maskRow := ((w + 31) / 32) * 4
	buf.Write(make([]byte, maskRow*h))
	return buf.Bytes()
}

