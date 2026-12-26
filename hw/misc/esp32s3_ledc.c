/*
 * ESP32-S3 LEDC. Register map from soc/ledc_reg.h (docs/audit.md):
 *   LSCHn_CONF0 +0x14n (TIMER_SEL bits 0..1, SIG_OUT_EN bit 2, IDLE_LV bit 3, PARA_UP bit 4),
 *   LSCHn_HPOINT +0x14n+4, LSCHn_DUTY +0x14n+8 (duty << 4), LSCHn_CONF1 +0x14n+0xC
 *   (DUTY_START bit 31), LSCHn_DUTY_R +0x14n+0x10, LSTIMERn_CONF +0xA0+8n (DUTY_RES
 *   bits 0..3, CLK_DIV bits 4..21, PAUSE 22, RST 23, TICK_SEL 24, PARA_UP 25),
 *   LSTIMERn_VALUE +0xA4+8n, INT_RAW/ST/ENA/CLR +0xC0..+0xCC (OVF timer n = bit n,
 *   DUTY_CHNG_END ch n = bit 4+n), CONF +0xD0 (APB_CLK_SEL bits 0..1).
 * CONF1 carries the hardware fade: DUTY_SCALE bits 0..9 (step size, integer duty units),
 * DUTY_CYCLE bits 10..19 (PWM periods per step), DUTY_NUM bits 20..29 (steps), DUTY_INC bit 30,
 * DUTY_START bit 31. DUTY_START with DUTY_NUM = 0 applies DUTY at once; with steps the output
 * walks from DUTY to DUTY +/- NUM*SCALE in guest time (NUM*CYCLE periods of the channel's timer),
 * DUTY_R follows, and DUTY_CHNG_END is raised when the last step lands. ESP-IDF's ledc_fade_isr
 * reads DUTY_R back to decide whether the fade reached its target and otherwise programs the next
 * segment: an instant "fade" that leaves the duty in place makes it re-arm forever and starves the
 * core in the level-1 dispatcher (docs/log.md 2026-09-06, frontlight auto-dim in the stock app).
 *
 * Ported from kycube/x4pro-emu, patches 0004, 0011 and 0032.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "hw/core/irq.h"
#include "hw/core/sysbus.h"
#include "hw/misc/esp32s3_ledc.h"

#define R_CH_BASE     0x00
#define R_CH_STRIDE   0x14
#define R_TIMER_BASE  0xA0
#define R_INT_RAW     0xC0
#define R_INT_ST      0xC4
#define R_INT_ENA     0xC8
#define R_INT_CLR     0xCC
#define R_CONF        0xD0
#define R_DATE        0xFC

#define CONF0_SIG_OUT_EN (1u << 2)
#define CONF1_DUTY_START (1u << 31)
#define CONF1_DUTY_INC   (1u << 30)
#define DUTY_MAX         0xFFFFFu

static void ledc_update_irq(ESP32S3LedcState *s)
{
    qemu_set_irq(s->irq, (s->int_raw & s->int_ena) != 0);
}

/* the fade's duty after `steps` steps of one scale each, clamped to 0..DUTY_MAX */
static uint32_t ledc_fade_duty(ESP32S3LedcState *s, int ch, uint64_t steps)
{
    uint64_t delta = steps * s->fade_scale[ch];
    if (s->fade_inc[ch]) {
        return (uint32_t)MIN((uint64_t)s->fade_from[ch] + delta, (uint64_t)DUTY_MAX);
    }
    return s->fade_from[ch] > delta ? s->fade_from[ch] - (uint32_t)delta : 0;
}

/* integer duty the output is at now: the fade walks it one scale per step in guest time */
static uint32_t ledc_cur_duty(ESP32S3LedcState *s, int ch)
{
    if (!s->fade_active[ch]) {
        return s->ch_duty_cur[ch];
    }
    int64_t steps = (qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) - s->fade_t0_ns[ch]) / s->fade_step_ns[ch];
    return ledc_fade_duty(s, ch, MIN(MAX(steps, 0), (int64_t)s->fade_num[ch]));
}

static uint32_t ledc_fade_target(ESP32S3LedcState *s, int ch)
{
    return ledc_fade_duty(s, ch, s->fade_num[ch]);
}

static int ledc_permille(ESP32S3LedcState *s, int ch, uint32_t duty)
{
    int timer = s->ch_conf0[ch] & 3;
    int res = s->timer_conf[timer] & 0xF;
    if (!res) {
        return 0;
    }
    uint32_t max = 1u << res;
    if (duty >= max) duty = max;
    return (int)((uint64_t)duty * 1000 / max);
}

int esp32s3_ledc_duty_permille(ESP32S3LedcState *s, int ch)
{
    if (ch < 0 || ch >= ESP32S3_LEDC_CHANNELS || !(s->ch_conf0[ch] & CONF0_SIG_OUT_EN)) {
        return -1;
    }
    return ledc_permille(s, ch, ledc_cur_duty(s, ch));
}

bool esp32s3_ledc_fading(ESP32S3LedcState *s, int ch)
{
    return ch >= 0 && ch < ESP32S3_LEDC_CHANNELS && s->fade_active[ch];
}

int esp32s3_ledc_fade_target_permille(ESP32S3LedcState *s, int ch)
{
    if (!esp32s3_ledc_fading(s, ch)) {
        return -1;
    }
    return ledc_permille(s, ch, ledc_fade_target(s, ch));
}

static void ledc_fade_done(ESP32S3LedcState *s, int ch)
{
    if (s->fade_active[ch]) {
        s->ch_duty_cur[ch] = ledc_fade_target(s, ch);
        s->fade_active[ch] = false;
    }
    s->int_raw |= 1u << (4 + ch);   /* DUTY_CHNG_END */
    ledc_update_irq(s);
}

static void ledc_fade_cb(void *opaque)
{
    ESP32S3LedcFadeCtx *ctx = opaque;
    ledc_fade_done(ctx->s, ctx->ch);
}

/* DUTY_START: apply DUTY now (no steps) or start walking towards DUTY +/- NUM*SCALE */
static void ledc_duty_start(ESP32S3LedcState *s, int ch, uint32_t conf1)
{
    uint32_t num = (conf1 >> 20) & 0x3FF, cycle = (conf1 >> 10) & 0x3FF, scale = conf1 & 0x3FF;
    uint32_t from = (s->ch_duty[ch] >> 4) & DUTY_MAX;
    uint32_t freq = esp32s3_ledc_freq_hz(s, ch);
    s->duty_updates++;
    if (s->fade_active[ch]) {
        timer_del(&s->fade_timer[ch]);
        s->fade_active[ch] = false;
    }
    s->ch_duty_cur[ch] = from;
    if (num == 0 || scale == 0 || cycle == 0 || freq == 0) {
        ledc_fade_done(s, ch);
        return;
    }
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    s->fade_active[ch] = true;
    s->fade_inc[ch] = (conf1 & CONF1_DUTY_INC) != 0;
    s->fade_from[ch] = from;
    s->fade_num[ch] = num;
    s->fade_scale[ch] = scale;
    s->fade_t0_ns[ch] = now;
    s->fade_step_ns[ch] = MAX((int64_t)cycle * 1000000000LL / freq, (int64_t)1);
    s->fades++;
    timer_mod_ns(&s->fade_timer[ch], now + s->fade_step_ns[ch] * num);
}

uint32_t esp32s3_ledc_freq_hz(ESP32S3LedcState *s, int ch)
{
    /* clk_div is Q18.8; source clock per CONF.APB_CLK_SEL: 1 = APB 80 MHz, 2 = RC_FAST ~17.5 MHz, 3 = XTAL 40 MHz */
    int timer = s->ch_conf0[ch] & 3;
    uint32_t res = s->timer_conf[timer] & 0xF;
    uint32_t div = (s->timer_conf[timer] >> 4) & 0x3FFFF;
    uint32_t src = 80000000;
    switch (s->conf & 3) { case 2: src = 17500000; break; case 3: src = 40000000; break; default: break; }
    if (!div || !res) return 0;
    return (uint32_t)(((uint64_t)src * 256) / div / (1u << res));
}

static uint64_t ledc_read(void *opaque, hwaddr addr, unsigned int size)
{
    ESP32S3LedcState *s = ESP32S3_LEDC(opaque);
    uint32_t r = 0;
    if (addr < R_TIMER_BASE) {
        int ch = addr / R_CH_STRIDE, off = addr % R_CH_STRIDE;
        switch (off) {
        case 0x0: r = s->ch_conf0[ch] & ~(1u << 4); break;
        case 0x4: r = s->ch_hpoint[ch]; break;
        case 0x8: r = s->ch_duty[ch]; break;
        case 0xC: r = s->ch_conf1[ch] & ~CONF1_DUTY_START; break;
        case 0x10: r = (ledc_cur_duty(s, ch) << 4) | (s->ch_duty[ch] & 0xF); break;   /* DUTY_R: the duty the output is at */
        }
        return r;
    }
    if (addr >= R_TIMER_BASE && addr < R_INT_RAW) {
        int t = (addr - R_TIMER_BASE) / 8;
        if (((addr - R_TIMER_BASE) % 8) == 0) {
            return s->timer_conf[t] & ~(1u << 25);
        }
        return 0;   /* timer value: not modelled */
    }
    switch (addr) {
    case R_INT_RAW: return s->int_raw;
    case R_INT_ST:  return s->int_raw & s->int_ena;
    case R_INT_ENA: return s->int_ena;
    case R_CONF:    return s->conf;
    case R_DATE:    return 0x19040100;
    default:
        qemu_log_mask(LOG_UNIMP, "esp32s3.ledc: unhandled read +0x%" HWADDR_PRIx "\n", addr);
        return 0;
    }
}

static void ledc_write(void *opaque, hwaddr addr, uint64_t value, unsigned int size)
{
    ESP32S3LedcState *s = ESP32S3_LEDC(opaque);
    uint32_t v = value;
    if (addr < R_TIMER_BASE) {
        int ch = addr / R_CH_STRIDE, off = addr % R_CH_STRIDE;
        switch (off) {
        case 0x0: s->ch_conf0[ch] = v; break;
        case 0x4: s->ch_hpoint[ch] = v; break;
        case 0x8: s->ch_duty[ch] = v; break;
        case 0xC:
            s->ch_conf1[ch] = v;
            if (v & CONF1_DUTY_START) {
                ledc_duty_start(s, ch, v);
            }
            break;
        default: break;
        }
        return;
    }
    if (addr >= R_TIMER_BASE && addr < R_INT_RAW) {
        int t = (addr - R_TIMER_BASE) / 8;
        if (((addr - R_TIMER_BASE) % 8) == 0) {
            s->timer_conf[t] = v;
        }
        return;
    }
    switch (addr) {
    case R_INT_ENA: s->int_ena = v; ledc_update_irq(s); break;
    case R_INT_CLR: s->int_raw &= ~v; ledc_update_irq(s); break;
    case R_INT_RAW: break;
    case R_CONF:    s->conf = v; break;
    default:
        qemu_log_mask(LOG_UNIMP, "esp32s3.ledc: unhandled write +0x%" HWADDR_PRIx " = 0x%x\n", addr, v);
    }
}

static const MemoryRegionOps ledc_ops = {
    .read = ledc_read,
    .write = ledc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid.min_access_size = 4,
    .valid.max_access_size = 4,
};

static void ledc_reset_hold(Object *obj, ResetType type)
{
    ESP32S3LedcState *s = ESP32S3_LEDC(obj);
    memset(s->ch_conf0, 0, sizeof(s->ch_conf0));
    memset(s->ch_hpoint, 0, sizeof(s->ch_hpoint));
    memset(s->ch_duty, 0, sizeof(s->ch_duty));
    memset(s->ch_duty_cur, 0, sizeof(s->ch_duty_cur));
    memset(s->ch_conf1, 0, sizeof(s->ch_conf1));
    for (int ch = 0; ch < ESP32S3_LEDC_CHANNELS; ch++) {
        timer_del(&s->fade_timer[ch]);
        s->fade_active[ch] = false;
    }
    memset(s->timer_conf, 0, sizeof(s->timer_conf));
    s->int_raw = s->int_ena = 0;
    s->conf = 0;
    ledc_update_irq(s);
}

static void ledc_init(Object *obj)
{
    ESP32S3LedcState *s = ESP32S3_LEDC(obj);
    SysBusDevice *sbd = SYS_BUS_DEVICE(obj);
    memory_region_init_io(&s->iomem, obj, &ledc_ops, s, TYPE_ESP32S3_LEDC, 0x1000);
    sysbus_init_mmio(sbd, &s->iomem);
    sysbus_init_irq(sbd, &s->irq);
    for (int ch = 0; ch < ESP32S3_LEDC_CHANNELS; ch++) {
        s->fade_ctx[ch].s = s;
        s->fade_ctx[ch].ch = ch;
        timer_init_ns(&s->fade_timer[ch], QEMU_CLOCK_VIRTUAL, ledc_fade_cb, &s->fade_ctx[ch]);
    }
}

static void ledc_class_init(ObjectClass *klass, const void *data)
{
    ResettableClass *rc = RESETTABLE_CLASS(klass);
    rc->phases.hold = ledc_reset_hold;
}

static const TypeInfo ledc_info = {
    .name = TYPE_ESP32S3_LEDC,
    .parent = TYPE_SYS_BUS_DEVICE,
    .instance_size = sizeof(ESP32S3LedcState),
    .instance_init = ledc_init,
    .class_init = ledc_class_init,
};

static void ledc_register_types(void)
{
    type_register_static(&ledc_info);
}

type_init(ledc_register_types)
