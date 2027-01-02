package dev.peek.app;

import java.awt.image.BufferedImage;
import java.io.*;
import java.nio.*;
import java.nio.file.*;
import java.security.MessageDigest;
import java.util.Arrays;
import javax.imageio.ImageIO;

/** Shipping Frame/JpegTemplates/PaletteDecoder on the JVM. Replace only Canvas
 * and BitmapFactory. Hand the same ImageIO samples to the Blood painter after
 * checking each compressed job byte for byte, including spliced headers. */
final class Reference implements PaletteDecoder.TileSink {
    final JpegTemplates jpeg = new JpegTemplates();
    int[] pixels, atlas;
    int width, height, images, copies, hits, puts, stripped;
    public void fillSolid(int x, int y, int w, int h, int color) {
        for (int i=0; i<h; i++) Arrays.fill(pixels, (i+y)*width+x, (i+y)*width+x+w, color);
    }
    public void drawTile(int x, int y, int w, int h, int[] src) {
        for (int i=0; i<h; i++) System.arraycopy(src, i*w, pixels, (i+y)*width+x, w);
    }
    private void cache(Frame.Cache cache, boolean put) {
        int tile = cache.halfTile ? 32 : 64, cols = (width+tile-1)/tile;
        for (Frame.CacheOp op : put ? cache.puts : cache.hits) {
            if (put) {
                puts++;
                if (atlas == null) atlas = new int[2048*2048];
            } else hits++;
            int x=op.tile%cols*tile, y=op.tile/cols*tile, w=Math.min(width-x,tile);
            int a=(op.slot/32*2048+op.slot%32)*64;
            for (int i=0; i<Math.min(tile,height-y); i++) {
                int dest=(y+i)*width+x;
                if (put) System.arraycopy(pixels,dest,atlas,a+i*2048,w);
                else System.arraycopy(atlas,a+i*2048,pixels,dest,w);
            }
        }
    }
    private byte[] rgba(int[] pixels) {
        byte[] b = new byte[pixels.length*4];
        int i=0;
        for (int c:pixels) {
            b[i++]=(byte)(c>>>16); b[i++]=(byte)(c>>>8); b[i++]=(byte)c; b[i++]=(byte)(c>>>24);
        }
        return b;
    }
    private void frame(byte[] b, DataOutputStream out) throws Exception {
        Frame f = new Frame(b);
        if (width!=f.width || height!=f.height) {
            width=f.width; height=f.height; pixels=new int[width*height];
        }
        for (Frame.Copy c:f.copies) {
            copies++;
            int[] temp=new int[c.w*c.h];
            for (int i=0;i<c.h;i++) System.arraycopy(pixels,(c.fromY+i)*width+c.fromX,temp,i*c.w,c.w);
            drawTile(c.x,c.y,c.w,c.h,temp);
        }
        if (f.cache != null) {
            if (f.cache.reset) atlas=null;
            cache(f.cache,false);
        }
        int key=JpegTemplates.key(f.quality,f.flags);
        ByteArrayOutputStream block=new ByteArrayOutputStream();
        for (Frame.Part p:f.parts) {
            if (p.format==Wire.FMT_PALETTE) {
                PaletteDecoder.decode(PaletteDecoder.inflate(b,p.offset,p.length),width,height,new int[4096],new int[128],this);
                continue;
            }
            byte[] body;
            if (p.format==Wire.FMT_JPEG_STRIPPED) {
                stripped++;
                body=jpeg.splice(key,b,p.offset,p.length);
            } else {
                if (p.format==Wire.FMT_JPEG) jpeg.prime(key,b,p.offset,p.length);
                body=Arrays.copyOfRange(b,p.offset,p.offset+p.length);
            }
            BufferedImage image;
            if (p.format==Wire.FMT_WEBP) {
                // The stock JDK has no WebP provider.
                var process=new ProcessBuilder("magick","webp:-","png:-").redirectError(ProcessBuilder.Redirect.INHERIT).start();
                try (var source=process.getOutputStream()) { source.write(body); }
                image=ImageIO.read(process.getInputStream());
                if (process.waitFor()!=0) throw new IOException("WebP decode failed");
            } else image=ImageIO.read(new ByteArrayInputStream(body));
            if (image.getWidth()!=p.w || image.getHeight()!=p.h) {
                BufferedImage dest=new BufferedImage(p.w,p.h,BufferedImage.TYPE_INT_ARGB);
                var g=dest.createGraphics();
                g.drawImage(image,0,0,p.w,p.h,null);
                g.dispose();
                image=dest;
            }
            int[] rgb=image.getRGB(0,0,p.w,p.h,null,0,p.w);
            drawTile(p.x,p.y,p.w,p.h,rgb);
            block.write(body);
            block.write(rgba(rgb));
            images++;
        }
        if (f.cache!=null) cache(f.cache,true);
        out.writeInt(block.size());
        block.writeTo(out);
        out.write(MessageDigest.getInstance("SHA-256").digest(rgba(pixels)));
    }
    public static void main(String[] args) throws Exception {
        var ref=new Reference();
        try (var out=new DataOutputStream(new BufferedOutputStream(System.out))) {
            for (String file:args) ref.frame(Files.readAllBytes(Path.of(file)),out);
        }
        System.err.printf("%d images (%d stripped), %d copies, %d hits, %d puts%n",
                ref.images,ref.stripped,ref.copies,ref.hits,ref.puts);
    }
}
