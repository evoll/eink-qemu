/*
 * ESP32-S3 LEDC (LED PWM) controller: low-speed channels 0..7, timers 0..3.
 * Duty, resolution and hardware fades (DUTY_START with DUTY_NUM steps of DUTY_SCALE every
 * DUTY_CYCLE PWM periods) are modelled; the result is an observable duty per channel that
 * follows a fade in guest time, and DUTY_CHNG_END when the last step lands.
 * Ported from kycube/x4pro-emu, patches 0004, 0011 and 0032.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#pragma once

#include "hw/core/sysbus.h"
#include "qemu/timer.h"

#define TYPE_ESP32S3_LEDC "esp32s3.ledc"
OBJECT_DECLARE_SIMPLE_TYPE(ESP32S3LedcState, ESP32S3_LEDC)

#define ESP32S3_LEDC_CHANNELS 8
#define ESP32S3_LEDC_TIMERS 4

typedef struct ESP32S3LedcFadeCtx {
    ESP32S3LedcState *s;
    int ch;
} ESP32S3LedcFadeCtx;

struct ESP32S3LedcState {
    SysBusDevice parent_obj;
    MemoryRegion iomem;
    qemu_irq irq;
    uint32_t ch_conf0[ESP32S3_LEDC_CHANNELS];
    uint32_t ch_hpoint[ESP32S3_LEDC_CHANNELS];
    uint32_t ch_duty[ESP32S3_LEDC_CHANNELS];    /* DUTY register as written (start duty << 4) */
    uint32_t ch_duty_cur[ESP32S3_LEDC_CHANNELS]; /* integer duty the output is at (DUTY_R >> 4) */
    uint32_t ch_conf1[ESP32S3_LEDC_CHANNELS];
    uint32_t timer_conf[ESP32S3_LEDC_TIMERS];
    uint32_t int_raw, int_ena, conf;
    uint64_t duty_updates, fades;
    /* a fade in progress: from -> from +/- num*scale, one step of scale every step_ns */
    bool fade_active[ESP32S3_LEDC_CHANNELS], fade_inc[ESP32S3_LEDC_CHANNELS];
    uint32_t fade_from[ESP32S3_LEDC_CHANNELS], fade_num[ESP32S3_LEDC_CHANNELS], fade_scale[ESP32S3_LEDC_CHANNELS];
    int64_t fade_t0_ns[ESP32S3_LEDC_CHANNELS], fade_step_ns[ESP32S3_LEDC_CHANNELS];
    QEMUTimer fade_timer[ESP32S3_LEDC_CHANNELS];
    ESP32S3LedcFadeCtx fade_ctx[ESP32S3_LEDC_CHANNELS];
};

/* duty in permille (0..1000) of the channel's current setting; -1 if the output is disabled */
int esp32s3_ledc_duty_permille(ESP32S3LedcState *s, int ch);
uint32_t esp32s3_ledc_freq_hz(ESP32S3LedcState *s, int ch);
/* fade in progress on the channel; target duty in permille of the running fade, -1 if none */
bool esp32s3_ledc_fading(ESP32S3LedcState *s, int ch);
int esp32s3_ledc_fade_target_permille(ESP32S3LedcState *s, int ch);
