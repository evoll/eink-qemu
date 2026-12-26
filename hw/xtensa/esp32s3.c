/*
 * ESP32S3 SoC and Machine
 *
 * Copyright (c) 2023-2024 Espressif Systems (Shanghai) Co. Ltd.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License version 2 or
 * (at your option) any later version.
 */

#include "qemu/osdep.h"
#include <zlib.h>
#include "qemu/wasm-boot-diagnostics.h"
#include "qemu/log.h"
#include "qemu/error-report.h"
#include "qemu/cutils.h"
#include "qemu/units.h"
#include "qapi/error.h"
#include "qemu/memalign.h"
#include "hw/core/boards.h"
#include "hw/core/loader.h"
#include "hw/core/sysbus.h"
#include "hw/xtensa/xtensa_memory.h"
#include "hw/misc/unimp.h"
#include "hw/core/irq.h"
#include "hw/i2c/i2c.h"
#include "hw/core/qdev-properties.h"

#include "target/xtensa/cpu.h"

#include "hw/misc/esp32s3_rtc_cntl.h"
#include "hw/misc/esp32s3_usb_otg.h"
#include "hw/misc/esp32s3_ledc.h"
#include "hw/xtensa/esp32s3_intc.h"

#include "hw/sd/dwc_sdmmc.h"
#include "hw/sd/sd.h"
#include "hw/misc/ssi_psram.h"
#include "core-esp32s3/core-isa.h"
#include "qemu/datadir.h"
#include "system/reset.h"
#include "system/cpus.h"
#include "system/runstate.h"
#include "system/runstate-action.h"
#include "system/blockdev.h"
#include "system/block-backend.h"
#include "net/net.h"
#include "elf.h"
#include "system/system.h"
#include "system/physmem.h"
#include "system/memory.h"
#include "exec/watchpoint.h"

#include "hw/ssi/esp32s3_spi.h"
#include "hw/misc/esp32s3_cache.h"
#include "hw/char/esp32s3_uart.h"
#include "hw/misc/esp32s3_rng.h"

#include "hw/nvram/esp32s3_efuse.h"
#include "hw/xtensa/esp32s3_clk.h"
#include "hw/dma/esp32s3_gdma.h"
#include "hw/misc/esp32s3_sha.h"
#include "hw/misc/esp32s3_aes.h"
#include "hw/misc/esp32s3_rsa.h"
#include "hw/misc/esp32s3_hmac.h"
#include "hw/misc/esp32s3_ds.h"
#include "hw/timer/esp32s3_timg.h"
#include "hw/timer/esp32s3_systimer.h"
#include "hw/gpio/esp32s3_gpio.h"
#include "hw/misc/esp32s3_xts_aes.h"
#include "hw/misc/esp32s3_pms.h"
#include "hw/net/can/esp32s3_twai.h"

#include "cpu_esp32s3.h"

#include "hw/misc/esp32c3_jtag.h"
#include "hw/display/esp_rgb.h"
#include "hw/ssi/ssi.h"
#include "monitor/qdev.h"
#include "qobject/qlist.h"
#include "hw/misc/esp32s3_ana.h"
#include "hw/misc/esp32_fe.h"
#include "hw/misc/esp32s3_wifi.h"

#define TYPE_ESP32S3_SOC "xtensa.esp32s3"
#define ESP32S3_SOC(obj) OBJECT_CHECK(Esp32s3SocState, (obj), TYPE_ESP32S3_SOC)

#define TYPE_ESP32S3_CPU XTENSA_CPU_TYPE_NAME("esp32s3")


enum {
    ESP32S3_MEMREGION_IROM,
    ESP32S3_MEMREGION_DROM,
    ESP32S3_MEMREGION_DRAM,
    ESP32S3_MEMREGION_IRAM,
    ESP32S3_MEMREGION_ICACHE,
    ESP32S3_MEMREGION_DCACHE,
    ESP32S3_MEMREGION_RTCSLOW,
    ESP32S3_MEMREGION_RTCFAST,
    ESP32S3_MEMREGION_FRAMEBUF,
};

static const struct MemmapEntry {
    hwaddr base;
    hwaddr size;
} esp32s3_memmap[] = {
    [ESP32S3_MEMREGION_DROM] = { 0x3ff00000, 0x20000 },
    [ESP32S3_MEMREGION_IROM] = { 0x40000000, 0x60000 },
    [ESP32S3_MEMREGION_DRAM] = { 0x3FC80000, 0x170000 },
    [ESP32S3_MEMREGION_IRAM] = { 0x40370000, 0x80000 },
    [ESP32S3_MEMREGION_DCACHE] = { 0x3c000000, ESP32S3_EXTMEM_REGION_SIZE },
    [ESP32S3_MEMREGION_ICACHE] = { 0x42000000, ESP32S3_EXTMEM_REGION_SIZE },
    [ESP32S3_MEMREGION_RTCSLOW] = { 0x50000000, 0x2000 },
    [ESP32S3_MEMREGION_RTCFAST] = { 0x600fe000, 0x2000 },
    /* Virtual Framebuffer, used for the graphical interface */
    [ESP32S3_MEMREGION_FRAMEBUF] = { 0x20000000, ESP_RGB_MAX_VRAM_SIZE },
};


#define ESP32S3_SOC_RESET_PROCPU    0x1
#define ESP32S3_SOC_RESET_APPCPU    0x2
#define ESP32S3_SOC_RESET_PERIPH    0x4
#define ESP32S3_SOC_RESET_DIG       (ESP32S3_SOC_RESET_PROCPU | ESP32S3_SOC_RESET_APPCPU | ESP32S3_SOC_RESET_PERIPH)
#define ESP32S3_SOC_RESET_RTC       0x8
#define ESP32S3_SOC_RESET_ALL       (ESP32S3_SOC_RESET_RTC | ESP32S3_SOC_RESET_DIG)

#define ESP32S3_IO_WARNING  0
/* Analog I2C master ANA_CONF0: BBPLL calibration is not modelled. */
#define ESP32S3_I2C_MST_ANA_CONF0_REG   0x6000E040
#define ESP32S3_I2C_MST_BBPLL_CAL_DONE  BIT(24)

typedef struct Esp32s3SocState {
    /*< private >*/
    DeviceState parent_obj;

    /*< public >*/
    XtensaCPU cpu[ESP32S3_CPU_COUNT];
    Esp32s3IntMatrixState intmatrix;
    ESP32S3UARTState uart[ESP32S3_UART_COUNT];
    ESP32S3GPIOState gpio;
    Esp32s3RngState rng;
    Esp32S3TWAIState twai;

    Esp32s3RtcCntlState rtc_cntl;

    BusState rtc_bus;
    BusState periph_bus;

    MemoryRegion cpu_specific_mem[ESP32S3_CPU_COUNT];
    ESP32S3SpiState spi1;
    ESP32S3CacheState cache;
    ESP32S3EfuseState efuse;
    ESP32S3ClockState clock;
    ESP32S3GdmaState gdma;
    ESP32S3ShaState sha;
    ESP32S3AesState aes;
    ESP32S3RsaState rsa;
    ESP32S3HmacState hmac;
    ESP32S3DsState ds;
    ESP32S3PmsState pms;

    ESP32S3XtsAesState xts_aes;
    ESP32S3TimgState timg[2];
    ESP32S3SysTimerState systimer;

    DeviceState *jtag;
    ESP32S3UsbOtgState *usb_otg;
    ESPRgbState rgb;

    MemoryRegion iomem;
    DWCSDMMCState sdmmc;
    DeviceState *eth;
    SsiPsramState *psram;

    uint32_t requested_reset;
} Esp32s3SocState;


/* Temporary macro to mark the CPU as in non-debugging mode */
#define A_ASSIST_DEBUG_CORE_0_DEBUG_MODE_REG    0x098

/* "QEMU" as a 32-bit value, can be used by the application to to check whether it is running in
 * QEMU or on real hardware */
#define RGB_QEMU_ORIGIN     0x51454d55
#define RGB_QEMU_ORIGIN_REG 0x3F8

static void remove_cpu_watchpoints(XtensaCPU* xcs)
{
    for (int i = 0; i < MAX_NDBREAK; ++i) {
        if (xcs->env.cpu_watchpoint[i]) {
            cpu_watchpoint_remove_by_ref(CPU(xcs), xcs->env.cpu_watchpoint[i]);
            xcs->env.cpu_watchpoint[i] = NULL;
        }
    }
}

static void esp32s3_dig_reset(void *opaque, int n, int level)
{
    Esp32s3SocState *s = ESP32S3_SOC(opaque);
    if (level) {
        s->requested_reset = ESP32S3_SOC_RESET_DIG;
        qemu_system_reset_request(SHUTDOWN_CAUSE_GUEST_RESET);
    }
}

static void esp32s3_reset_cpu(CPUState *cpu, run_on_cpu_data data)
{
    Esp32s3SocState *s = data.host_ptr;
    unsigned n = cpu == CPU(&s->cpu[0]) ? 0 : 1;

    xtensa_select_static_vectors(&s->cpu[n].env,
                                 s->rtc_cntl.stat_vector_sel[n]);
    remove_cpu_watchpoints(&s->cpu[n]);
    cpu_reset(cpu);
    /* ESP32-S3 silicon resets with all coprocessors enabled. */
    s->cpu[n].env.sregs[CPENABLE] = 0xff;
}

static void esp32s3_cpu_reset(void *opaque, int n, int level)
{
    Esp32s3SocState *s = ESP32S3_SOC(opaque);
    CPUState *cpu = CPU(&s->cpu[n]);

    if (!level) {
        return;
    }
    /* Preserve -no-reboot for PRO CPU resets; APP CPU resets are local. */
    if (n == 0 && reboot_action == REBOOT_ACTION_SHUTDOWN) {
        qemu_system_shutdown_request(SHUTDOWN_CAUSE_GUEST_RESET);
        return;
    }

    /*
     * A system reset also walks the default sysbus and resets shared devices.
     * In particular, resetting the clock controller would gate the calling
     * core halfway through esp_restart(), leaving its old PC and stack to be
     * resumed by the next firmware. Reset only the requested CPU instead.
     */
    if (cpu == current_cpu) {
        /* Leave the current TB before changing its CPU state. */
        async_run_on_cpu(cpu, esp32s3_reset_cpu, RUN_ON_CPU_HOST_PTR(s));
    } else {
        run_on_cpu(cpu, esp32s3_reset_cpu, RUN_ON_CPU_HOST_PTR(s));
    }
}

static void esp32s3_soc_reset(DeviceState *dev)
{
    Esp32s3SocState *s = ESP32S3_SOC(dev);
    /* No reset requested by the guest: QEMU start or an external reset. */
    bool power_on = s->requested_reset == 0;
    if (power_on) {
        s->requested_reset = ESP32S3_SOC_RESET_ALL;
    }
    if (s->requested_reset & ESP32S3_SOC_RESET_PERIPH) {
        device_cold_reset(DEVICE(&s->intmatrix));
        if (s->usb_otg) {
            device_cold_reset(DEVICE(s->usb_otg));
        }
        Object *ledc = object_resolve_path_component(OBJECT(s), "ledc");
        if (ledc) {
            device_cold_reset(DEVICE(ledc));
        }
        for (int i = 0; i < ESP32S3_UART_COUNT; ++i) {
            device_cold_reset(DEVICE(&s->uart[i]));
        }
    }
    if (s->requested_reset & ESP32S3_SOC_RESET_PROCPU) {
        esp32s3_reset_cpu(CPU(&s->cpu[0]), RUN_ON_CPU_HOST_PTR(s));
    }
    if (s->requested_reset & ESP32S3_SOC_RESET_APPCPU && (ESP32S3_CPU_COUNT > 1)) {
        esp32s3_reset_cpu(CPU(&s->cpu[1]), RUN_ON_CPU_HOST_PTR(s));
    }
    if (s->requested_reset & ESP32S3_SOC_RESET_PERIPH) {
        /* Reset CPU clock gates after CPU reset so RTC stalls from deep sleep
         * cannot keep the application core stopped on the next boot. */
        s->rtc_cntl.sw_cpu_stall_reg = 0;
        s->rtc_cntl.options0_reg &= ~0xf;
        device_cold_reset(DEVICE(&s->clock));
    }
    esp32s3_rtc_cntl_boot(&s->rtc_cntl, power_on,
                          s->requested_reset & ESP32S3_SOC_RESET_PERIPH);
    s->requested_reset = 0;
}

static void esp32s3_cpu_stall(void* opaque, int n, int level)
{
    Esp32s3SocState *s = ESP32S3_SOC(opaque);
    esp32s3_clock_set_cpu_stall(&s->clock, n, level);
}

static void esp32s3_clk_update(void* opaque, int n, int level)
{
    if (!level) {
        return;
    }
}

static void esp32s3_soc_add_periph_device(MemoryRegion *dest, void* dev, hwaddr dport_base_addr)
{
    MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(dev), 0);
    memory_region_add_subregion_overlap(dest, dport_base_addr, mr, 0);
    MemoryRegion *mr_apb = g_new(MemoryRegion, 1);
    char *name = g_strdup_printf("mr-apb-0x%08x", (uint32_t) dport_base_addr);
    memory_region_init_alias(mr_apb, OBJECT(dev), name, mr, 0, memory_region_size(mr));
    g_free(name);
}

#define MB (1024*1024)

static void esp32s3_init_spi_flash(Esp32s3SocState *ms, BlockBackend* blk)
{
    DeviceState *spi_master = DEVICE(&ms->spi1);
    BusState* spi_bus = qdev_get_child_bus(spi_master, "spi");
    const char* flash_model = NULL;
    int64_t image_size = blk_getlength(blk);

    switch (image_size) {
        case 2 * MB:
            flash_model = "w25x16";
            break;
        case 4 * MB:
            flash_model = "gd25q32";
            break;
        case 8 * MB:
            flash_model = "gd25q64";
            break;
        case 16 * MB:
            flash_model = "is25lp128";
            break;
        default:
            error_report("Drive size error: only 2, 4, 8, and 16MB images are supported");
            return;
    }

    /* Create the SPI flash model */
    DeviceState *flash_dev = qdev_new(flash_model);
    qdev_prop_set_drive(flash_dev, "drive", blk);

    /* Realize the SPI flash, its "drive" (blk) property must already be set! */
    qdev_realize(flash_dev, spi_bus, &error_fatal);
    qdev_connect_gpio_out_named(spi_master, SSI_GPIO_CS, 0,
                                qdev_get_gpio_in_named(flash_dev, SSI_GPIO_CS, 0));
}

static void esp32s3_machine_init_psram(Esp32s3SocState *ms, uint32_t size_mbytes)
{
    /* PSRAM attached to SPI1, CS1 */
    DeviceState *spi_master = DEVICE(&ms->spi1);
    BusState* spi_bus = qdev_get_child_bus(spi_master, "spi");
    DeviceState *psram = qdev_new(TYPE_SSI_PSRAM);
    qdev_prop_set_uint32(psram, "size_mbytes", size_mbytes);
    qdev_prop_set_uint8(psram, "cs", 1);
    qdev_realize(psram, spi_bus, &error_fatal);
    ms->psram = SSI_PSRAM(psram);
    qdev_connect_gpio_out_named(spi_master, SSI_GPIO_CS, 1,
                                qdev_get_gpio_in_named(psram, SSI_GPIO_CS, 0));
}

static void esp32s3_machine_init_sd(Esp32s3SocState *ss, DeviceState *spi_sd)
{
    DriveInfo *dinfo = drive_get(IF_SD, 0, 0);
    if (dinfo) {
        DeviceState *card;

        card = qdev_new(spi_sd ? TYPE_SD_CARD_SPI : TYPE_SD_CARD);
        qdev_prop_set_drive_err(card, "drive", blk_by_legacy_dinfo(dinfo),
                                &error_fatal);
        /* See the comment on not using sysbus-default in esp32_machine_init_i2c */
        DeviceState *sdmmc = spi_sd ? spi_sd : DEVICE(&ss->sdmmc);
        SDBus* sd_bus = SD_BUS(qdev_get_child_bus(sdmmc, "sd-bus"));
        qdev_realize_and_unref(card, BUS(sd_bus), &error_fatal);
    }
}

struct Esp32s3MachineState {
    MachineState parent;

    Esp32s3SocState esp32s3;
    DeviceState *flash_dev;
    bool uc8279_68;
    bool ssd1677;
    bool sd_spi;
    bool sd_spi_explicit;
    uint64_t gpio_trace_mask;
};
#define TYPE_ESP32S3_MACHINE MACHINE_TYPE_NAME("esp32s3")
#define TYPE_X4PRO_MACHINE MACHINE_TYPE_NAME("x4pro")
#define TYPE_X4CLASSIC_MACHINE MACHINE_TYPE_NAME("x4classic")
#define TYPE_PICCO_MACHINE MACHINE_TYPE_NAME("picco")

static void esp32s3_init_openeth(Esp32s3SocState *ms)
{
    MemoryRegion* mr = NULL;
    SysBusDevice* sbd = NULL;

    MemoryRegion* sys_mem = get_system_memory();

    /* Create a new OpenCores Ethernet component */
    DeviceState* open_eth_dev = qemu_create_nic_device("open_eth", true, NULL);
    if (!open_eth_dev) {
        return;
    }
    ms->eth = open_eth_dev;
    sbd = SYS_BUS_DEVICE(open_eth_dev);
    sysbus_realize(sbd, &error_fatal);

    /* OpenCores Ethernet has two memory regions: one for registers and one for descriptors,
        * we need to provide one I/O range for each of them */
    mr = sysbus_mmio_get_region(sbd, 0);
    memory_region_add_subregion_overlap(sys_mem, DR_REG_EMAC_BASE, mr, 0);
    mr = sysbus_mmio_get_region(sbd, 1);
    memory_region_add_subregion_overlap(sys_mem, DR_REG_EMAC_BASE + 0x400, mr, 0);

    sysbus_connect_irq(sbd, 0,
                        qdev_get_gpio_in(DEVICE(&ms->intmatrix), ETS_ETH_MAC_INTR_SOURCE));
}


static void esp32s3_soc_realize(DeviceState *dev, Error **errp)
{
    Esp32s3SocState *s = ESP32S3_SOC(dev);
    MachineState *ms = MACHINE(qdev_get_machine());
    DeviceState* intmatrix_dev = DEVICE(&s->intmatrix);
    MemoryRegion *sys_mem = get_system_memory();

    const struct MemmapEntry *memmap = esp32s3_memmap;

    MemoryRegion *iram = g_new(MemoryRegion, 1);
    MemoryRegion *rtcslow = g_new(MemoryRegion, 1);
    MemoryRegion *rtcfast = g_new(MemoryRegion, 1);

    for (int i = 0; i < ms->smp.cpus; ++i) {
        MemoryRegion *drom = g_new(MemoryRegion, 1);
        MemoryRegion *irom = g_new(MemoryRegion, 1);

        char name[20];
        snprintf(name, sizeof(name), "cpu%d-mem", i);
        memory_region_init(&s->cpu_specific_mem[i], NULL, name, UINT32_MAX);

        CPUState* cs = CPU(&s->cpu[i]);
        cpu_address_space_init(cs, 0, "cpu-memory", &s->cpu_specific_mem[i]);

        MemoryRegion *cpu_view_sysmem = g_new(MemoryRegion, 1);
        snprintf(name, sizeof(name), "cpu%d-sysmem", i);
        memory_region_init_alias(cpu_view_sysmem, NULL, name, sys_mem, 0, UINT32_MAX);
        memory_region_add_subregion_overlap(&s->cpu_specific_mem[i], 0, cpu_view_sysmem, 0);
        object_property_set_link(OBJECT(cs), "memory",
                                 OBJECT(&s->cpu_specific_mem[i]), &error_abort);

        snprintf(name, sizeof(name), "esp32s3.irom.cpu%d", i);
        memory_region_init_rom(irom, NULL, name, memmap[ESP32S3_MEMREGION_IROM].size, &error_fatal);
        memory_region_add_subregion(&s->cpu_specific_mem[i], memmap[ESP32S3_MEMREGION_IROM].base, irom);

        const hwaddr offset_in_orig = 0x40000;
        snprintf(name, sizeof(name), "esp32s3.drom.cpu%d", i);
        memory_region_init_alias(drom, NULL, name, irom, offset_in_orig, memmap[ESP32S3_MEMREGION_DROM].size);
        memory_region_add_subregion(sys_mem, memmap[ESP32S3_MEMREGION_DROM].base, drom);
    }


    memory_region_init_ram(iram, NULL, "esp32s3.iram",
                           memmap[ESP32S3_MEMREGION_IRAM].size, &error_fatal);
    memory_region_add_subregion(sys_mem, memmap[ESP32S3_MEMREGION_IRAM].base, iram);

    memory_region_init_ram(rtcslow, NULL, "esp32s3.rtcslow",
                           memmap[ESP32S3_MEMREGION_RTCSLOW].size, &error_fatal);
    memory_region_add_subregion(sys_mem, memmap[ESP32S3_MEMREGION_RTCSLOW].base, rtcslow);

    memory_region_init_ram(rtcfast, NULL, "esp32s3.rtcfast",
                           memmap[ESP32S3_MEMREGION_RTCFAST].size, &error_fatal);
    memory_region_add_subregion(sys_mem, memmap[ESP32S3_MEMREGION_RTCFAST].base, rtcfast);

    for (int i = 0; i < ms->smp.cpus; ++i) {
        qdev_realize(DEVICE(&s->cpu[i]), NULL, &error_fatal);
    }


    for (int i = 0; i < ESP32S3_CPU_COUNT; ++i) {
        char name[16];
        snprintf(name, sizeof(name), "cpu%d", i);
        object_property_set_link(OBJECT(&s->intmatrix), name, OBJECT(qemu_get_cpu(i)), &error_abort);
    }
    qdev_realize(DEVICE(&s->intmatrix), &s->periph_bus, &error_fatal);


    qdev_realize(DEVICE(&s->rtc_cntl), &s->rtc_bus, &error_fatal);
    esp32s3_soc_add_periph_device(sys_mem, &s->rtc_cntl, DR_REG_RTCCNTL_BASE);
    /* The RTC IO block (EXT0 pad select, pad levels) belongs to the same device. */
    memory_region_add_subregion_overlap(sys_mem, DR_REG_RTCIO_BASE,
        sysbus_mmio_get_region(SYS_BUS_DEVICE(&s->rtc_cntl), 1), 1);

    qdev_connect_gpio_out_named(DEVICE(&s->rtc_cntl), ESP32S3_RTC_DIG_RESET_GPIO, 0,
                                qdev_get_gpio_in_named(dev, ESP32S3_RTC_DIG_RESET_GPIO, 0));
    qdev_connect_gpio_out_named(DEVICE(&s->rtc_cntl), ESP32S3_RTC_CLK_UPDATE_GPIO, 0,
                                qdev_get_gpio_in_named(dev, ESP32S3_RTC_CLK_UPDATE_GPIO, 0));
    for (int i = 0; i < ms->smp.cpus; ++i) {
        qdev_connect_gpio_out_named(DEVICE(&s->rtc_cntl), ESP32S3_RTC_CPU_RESET_GPIO, i,
                                    qdev_get_gpio_in_named(dev, ESP32S3_RTC_CPU_RESET_GPIO, i));
        qdev_connect_gpio_out_named(DEVICE(&s->rtc_cntl), ESP32S3_RTC_CPU_STALL_GPIO, i,
                                    qdev_get_gpio_in_named(dev, ESP32S3_RTC_CPU_STALL_GPIO, i));
    }

    for (int i = 0; i < ESP32S3_UART_COUNT; ++i) {
        const hwaddr uart_base[] = {DR_REG_UART_BASE, DR_REG_UART1_BASE, DR_REG_UART2_BASE};
        qdev_realize(DEVICE(&s->uart[i]), &s->periph_bus, &error_fatal);
        esp32s3_soc_add_periph_device(sys_mem, &s->uart[i], uart_base[i]);
        sysbus_connect_irq(SYS_BUS_DEVICE(&s->uart[i]), 0,
                           qdev_get_gpio_in(intmatrix_dev, ETS_UART0_INTR_SOURCE + i));
    }

    qdev_realize(DEVICE(&s->sdmmc), &s->periph_bus, &error_fatal);
    esp32s3_soc_add_periph_device(sys_mem, &s->sdmmc, DR_REG_SDMMC_BASE);
    sysbus_connect_irq(SYS_BUS_DEVICE(&s->sdmmc), 0,
                       qdev_get_gpio_in(intmatrix_dev, ETS_SDIO_HOST_INTR_SOURCE));

    /* Emulation of APB_CTRL_DATE_REG, needed for ECO3 revision detection.
     * This is a small hack to avoid creating a whole new device just to emulate one
     * register.
     */
    const hwaddr apb_ctrl_regs = DR_REG_APB_CTRL_BASE;
    MemoryRegion *apbctrl_mem = g_new(MemoryRegion, 1);
    memory_region_init_ram(apbctrl_mem, NULL, "esp32s3.apbctrl", 0x400 /* bytes */, &error_fatal);
    memory_region_add_subregion(sys_mem, apb_ctrl_regs, apbctrl_mem);
    uint32_t apb_ctrl_date_reg_val = 0x16042000 | 0x80000000;  /* MSB indicates ECO3 silicon revision */
    uint32_t qemu_sig = RGB_QEMU_ORIGIN;
    physical_memory_write(apb_ctrl_regs + 0x7c, &apb_ctrl_date_reg_val, 4);
    physical_memory_write(apb_ctrl_regs + RGB_QEMU_ORIGIN_REG, &qemu_sig, 4);

    qemu_register_resettable(OBJECT(dev));

    /* TWAI realization */
    {
        /* Initialize and realize the TWAI device */
        sysbus_realize(SYS_BUS_DEVICE(&s->twai), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&s->twai), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_TWAI_BASE, mr, 0);
        /* Connect TWAI interrupt to the interrupt matrix */
        sysbus_connect_irq(SYS_BUS_DEVICE(&s->twai), 0,
                          qdev_get_gpio_in(intmatrix_dev, ETS_TWAI_INTR_SOURCE));
    }
}


static uint64_t esp32s3_io_read(void *opaque, hwaddr addr, unsigned int size)
{
    /* The BBPLL is not emulated, so calibration is always complete. */
    if (ESP32S3_IO_START_ADDR + addr == ESP32S3_I2C_MST_ANA_CONF0_REG) {
        return ESP32S3_I2C_MST_BBPLL_CAL_DONE;
    }
#if ESP32S3_IO_WARNING
    warn_report("[ESP32-S3] Unsupported read to $%08lx, size = %i\n", ESP32S3_IO_START_ADDR + addr, size);
#endif
    return 0;
}


static void esp32s3_io_write(void *opaque, hwaddr addr, uint64_t value, unsigned int size)
{
#if ESP32S3_IO_WARNING
        warn_report("[ESP32-S3] Unsupported write $%08lx = %08lx\n", ESP32S3_IO_START_ADDR + addr, value);
#endif
}


/* Define operations for I/OS */
static const MemoryRegionOps esp32s3_io_ops = {
    .read =  esp32s3_io_read,
    .write = esp32s3_io_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
};



static void esp32s3_soc_init(Object *obj)
{
    Esp32s3SocState *s = ESP32S3_SOC(obj);
    MachineState *ms = MACHINE(qdev_get_machine());
    char name[16];

#ifdef __EMSCRIPTEN__
    if (qemu_wasm_boot_diagnostics_enabled()) {
        fprintf(stderr, "WASM_ESP32S3_SOC_INIT_BEGIN machine=%s cpu_type=%s\n",
                object_get_typename(qdev_get_machine()),
                ms->cpu_type ? ms->cpu_type : "(null)");
        fflush(stderr);
    }
#endif

    qbus_init(&s->periph_bus, sizeof(s->periph_bus),
                        TYPE_SYSTEM_BUS, DEVICE(s), "esp32-periph-bus");
    qbus_init(&s->rtc_bus, sizeof(s->rtc_bus),
                        TYPE_SYSTEM_BUS, DEVICE(s), "esp32-rtc-bus");

    /* Register the exact CPU model required by this SoC before instantiation. */
    xtensa_esp32s3_register_core();
#ifdef __EMSCRIPTEN__
    if (qemu_wasm_boot_diagnostics_enabled()) {
        ObjectClass *cpu_oc = object_class_by_name(TYPE_ESP32S3_CPU);
        fprintf(stderr, "WASM_ESP32S3_CPU_CLASS type=%s registered=%d\n",
                TYPE_ESP32S3_CPU, cpu_oc != NULL);
        fflush(stderr);
    }
#endif

    for (int i = 0; i < ms->smp.cpus; ++i) {
        snprintf(name, sizeof(name), "cpu%d", i);

        object_initialize_child(obj, name, &s->cpu[i], TYPE_ESP32S3_CPU);
#ifdef __EMSCRIPTEN__
        if (qemu_wasm_boot_diagnostics_enabled()) {
            fprintf(stderr,
                    "WASM_ESP32S3_CPU_BIND cpu=%d requested=%s actual=%s model=%s\n",
                    i, TYPE_ESP32S3_CPU,
                    object_get_typename(OBJECT(&s->cpu[i])),
                    s->cpu[i].env.config ? s->cpu[i].env.config->name : "(null)");
            fflush(stderr);
        }
#endif
        // Allocate memory for TIE registers
        s->cpu[i].env.ext = qemu_memalign(16, sizeof(CPUXtensaEsp32s3State));

        if (i == 0)
        {
            s->cpu[i].env.sregs[PRID] = 0xcdcd;
        }
        if (i == 1)
        {
            s->cpu[i].env.sregs[PRID] = 0xabab;
        }
    }

    for (int i = 0; i < ESP32S3_UART_COUNT; ++i) {
        snprintf(name, sizeof(name), "uart%d", i);
        object_initialize_child(obj, name, &s->uart[i], TYPE_ESP32S3_UART);
    }

    object_property_add_alias(obj, "serial0", OBJECT(&s->uart[0]), "chardev");
    object_property_add_alias(obj, "serial1", OBJECT(&s->uart[1]), "chardev");
    // object_property_add_alias(obj, "serial2", OBJECT(&s->uart[2]), "chardev");
    qdev_prop_set_chr(DEVICE(&s->uart[0]), "chardev", serial_hd(0));
    qdev_prop_set_chr(DEVICE(&s->uart[1]), "chardev", serial_hd(1));
    // qdev_prop_set_chr(DEVICE(&s->uart[2]), "chardev", serial_hd(2));

    object_initialize_child(obj, "intmatrix", &s->intmatrix, TYPE_ESP32S3_INTMATRIX);

    object_initialize_child(obj, "rtc_cntl", &s->rtc_cntl, TYPE_ESP32S3_RTC_CNTL);

    qdev_init_gpio_in_named(DEVICE(s), esp32s3_dig_reset,  ESP32S3_RTC_DIG_RESET_GPIO, 1);
    qdev_init_gpio_in_named(DEVICE(s), esp32s3_cpu_reset,  ESP32S3_RTC_CPU_RESET_GPIO, ESP32S3_CPU_COUNT);
    qdev_init_gpio_in_named(DEVICE(s), esp32s3_cpu_stall,  ESP32S3_RTC_CPU_STALL_GPIO, ESP32S3_CPU_COUNT);
    qdev_init_gpio_in_named(DEVICE(s), esp32s3_clk_update, ESP32S3_RTC_CLK_UPDATE_GPIO, 1);

    object_initialize_child(obj, "twai", &s->twai, TYPE_ESP32S3_TWAI);

    object_initialize_child(obj, "sdmmc", &s->sdmmc, TYPE_DWC_SDMMC);
}

static void esp32s3_soc_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);
    ResettableClass *rc = RESETTABLE_CLASS(klass);

    dc->realize = esp32s3_soc_realize;
    device_class_set_legacy_reset(dc, esp32s3_soc_reset);
    /* The selective handler owns resets of the peripheral and RTC domains. */
    rc->child_foreach = NULL;
}

static const TypeInfo esp32s3_soc_info = {
    .name = TYPE_ESP32S3_SOC,
    .parent = TYPE_DEVICE,
    .instance_size = sizeof(Esp32s3SocState),
    .instance_init = esp32s3_soc_init,
    .class_init = esp32s3_soc_class_init
};

static void esp32s3_soc_register_types(void)
{
    type_register_static(&esp32s3_soc_info);
}

type_init(esp32s3_soc_register_types)


static uint64_t translate_phys_addr(void *opaque, uint64_t addr)
{
    XtensaCPU *cpu = opaque;
    TranslateForDebugResult tres;

    if (!cpu_translate_for_debug(CPU(cpu), addr, &tres)) {
        return -1;
    }
    return tres.physaddr;
}

OBJECT_DECLARE_SIMPLE_TYPE(Esp32s3MachineState, ESP32S3_MACHINE)

// -----------------------------------------------

static void esp32s3_soc_add_unimp_device(MemoryRegion *dest, const char* name, hwaddr dport_base_addr, size_t size)
{
    create_unimplemented_device(name, dport_base_addr, size);
    char * name_apb = g_strdup_printf("%s-apb", name);
    create_unimplemented_device(name_apb, dport_base_addr + APB_REG_BASE, size);
    g_free(name_apb);
}

static void x4pro_board_init(Esp32s3SocState *ss, DeviceState *spi2,
                             BlockBackend *flash);
static void x4classic_board_init(Esp32s3SocState *ss, DeviceState *spi2,
                                 BlockBackend *flash);
static void picco_board_init(Esp32s3SocState *ss, DeviceState *spi2);

static ram_addr_t esp32s3_fixup_ram_size(ram_addr_t requested_size);

static void esp32s3_machine_init(MachineState *machine)
{
#ifdef __EMSCRIPTEN__
    if (qemu_wasm_boot_diagnostics_enabled()) {
        MachineClass *mc = MACHINE_GET_CLASS(machine);
        fprintf(stderr,
                "WASM_ESP32S3_MACHINE_INIT class=%s object=%s cpu_type=%s\n",
                object_class_get_name(OBJECT_CLASS(mc)),
                object_get_typename(OBJECT(machine)),
                machine->cpu_type ? machine->cpu_type : "(null)");
        fflush(stderr);
    }
#endif
    machine->ram_size = esp32s3_fixup_ram_size(machine->ram_size);
    DriveInfo *dinfo = drive_get(IF_MTD, 0, 0);
    BlockBackend* blk = NULL;
    if (dinfo) {
        /* MTD was given! We need to initialize and emulate SPI flash */
        qemu_log("Adding SPI flash device\n");
        blk = blk_by_legacy_dinfo(dinfo);
    } else {
        qemu_log("Not initializing SPI Flash\n");
    }

    MemoryRegion *sys_mem = get_system_memory();
    Esp32s3MachineState *ms = ESP32S3_MACHINE(machine);
    object_initialize_child(OBJECT(ms), "soc", &ms->esp32s3, TYPE_ESP32S3_SOC);
    Esp32s3SocState *ss = ESP32S3_SOC(&ms->esp32s3);

    MemoryRegion *dram = g_new(MemoryRegion, 1);
    const struct MemmapEntry *memmap = esp32s3_memmap;

    memory_region_init_ram(dram, NULL, "esp32s3.dram",
                           memmap[ESP32S3_MEMREGION_DRAM].size, &error_fatal);
    memory_region_add_subregion(sys_mem, memmap[ESP32S3_MEMREGION_DRAM].base, dram);

    /* Bluetooth controller exchange memory, separate from application DRAM. */
    MemoryRegion *bt_em = g_new(MemoryRegion, 1);
    memory_region_init_ram(bt_em, NULL, "esp32s3.bt-em", 64 * KiB,
                           &error_fatal);
    memory_region_add_subregion(sys_mem, 0x3fc00000, bt_em);


    memory_region_init_io(&ss->iomem, OBJECT(&ss->cpu[0]), &esp32s3_io_ops,
                          NULL, "esp32s3.iomem", 0xd1000);
    memory_region_add_subregion(sys_mem, ESP32S3_IO_START_ADDR, &ss->iomem);

    // qdev_prop_set_chr(DEVICE(ss), "serial0", serial_hd(0));
    // qdev_prop_set_chr(DEVICE(ss), "serial1", serial_hd(1));
    // qdev_prop_set_chr(DEVICE(ss), "serial2", serial_hd(2));

    qdev_realize(DEVICE(ss), NULL, &error_fatal);

    object_initialize_child(OBJECT(ss), "extmem", &ss->cache, TYPE_ESP32S3_CACHE);
    object_initialize_child(OBJECT(ss), "spi1", &ss->spi1, TYPE_ESP32S3_SPI);
    object_initialize_child(OBJECT(ss), "efuse", &ss->efuse, TYPE_ESP32S3_EFUSE);
    ss->jtag = qdev_new("misc.esp32s3.usb_serial_jtag");
    object_property_add_child(OBJECT(ss), "jtag", OBJECT(ss->jtag));
    object_initialize_child(OBJECT(ss), "gpio", &ss->gpio, TYPE_ESP32S3_GPIO);
    ss->gpio.trace_mask = ESP32S3_MACHINE(qdev_get_machine())->gpio_trace_mask;
    object_initialize_child(OBJECT(ss), "rng", &ss->rng, TYPE_ESP32S3_RNG);

    object_initialize_child(OBJECT(ss), "clock", &ss->clock, TYPE_ESP32S3_CLOCK);

    object_initialize_child(OBJECT(ss), "gdma", &ss->gdma, TYPE_ESP32S3_GDMA);
    object_initialize_child(OBJECT(ss), "sha", &ss->sha, TYPE_ESP32S3_SHA);
    object_initialize_child(OBJECT(ss), "aes", &ss->aes, TYPE_ESP32S3_AES);
    object_initialize_child(OBJECT(ss), "rsa", &ss->rsa, TYPE_ESP32S3_RSA);
    object_initialize_child(OBJECT(ss), "hmac", &ss->hmac, TYPE_ESP32S3_HMAC);
    object_initialize_child(OBJECT(ss), "ds", &ss->ds, TYPE_ESP32S3_DS);
    object_initialize_child(OBJECT(ss), "pms", &ss->pms, TYPE_ESP32S3_PMS);

    object_initialize_child(OBJECT(ss), "xts_aes", &ss->xts_aes, TYPE_ESP32S3_XTS_AES);
    object_initialize_child(OBJECT(ss), "timg0", &ss->timg[0], TYPE_ESP32S3_TIMG);
    object_initialize_child(OBJECT(ss), "timg1", &ss->timg[1], TYPE_ESP32S3_TIMG);
    object_initialize_child(OBJECT(ss), "systimer", &ss->systimer, TYPE_ESP32S3_SYSTIMER);
    object_initialize_child(OBJECT(ss), "rgb", &ss->rgb, TYPE_ESP_RGB);

    DeviceState* intmatrix_dev = DEVICE(&ss->intmatrix);
    {
        /* Store the current Machine CPU in the interrupt matrix */
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->intmatrix), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_INTERRUPT_BASE, mr, 0);
    }

    /* Initialize OpenCores Ethernet controller now sicne it requires the interrupt matrix */
    esp32s3_init_openeth(ss);

    /* USB Serial JTAG realization */
    {
        sysbus_realize_and_unref(SYS_BUS_DEVICE(ss->jtag), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(ss->jtag), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_USB_SERIAL_JTAG_BASE, mr, 0);
        sysbus_connect_irq(SYS_BUS_DEVICE(ss->jtag), 0,
                           qdev_get_gpio_in(intmatrix_dev, ETS_USB_SERIAL_JTAG_INTR_SOURCE));
    }

    /* The S3 USB OTG device core and PHY routing are distinct from USJ.
     * Keep the serial console available for emulator diagnostics. */
    {
        DeviceState *usb = qdev_new(TYPE_ESP32S3_USB_OTG);
        ss->usb_otg = ESP32S3_USB_OTG(usb);
        object_property_add_child(OBJECT(ss), "usb-otg", OBJECT(usb));
        SysBusDevice *sbd = SYS_BUS_DEVICE(usb);
        sysbus_realize_and_unref(sbd, &error_fatal);
        memory_region_add_subregion_overlap(sys_mem, ESP32S3_USB_OTG_BASE,
                                            sysbus_mmio_get_region(sbd, 0), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_USB_WRAP_BASE,
                                            sysbus_mmio_get_region(sbd, 1), 0);
        memory_region_add_subregion_overlap(sys_mem,
            DR_REG_RTCCNTL_BASE + ESP32S3_RTC_USB_CONF_OFF,
            sysbus_mmio_get_region(sbd, 2), 1);
        sysbus_connect_irq(sbd, 0,
                           qdev_get_gpio_in(intmatrix_dev, ETS_USB_INTR_SOURCE));
    }

    /* LEDC hardware fade must reach DUTY_R before the completion IRQ.
     * An instantaneous or absent fade breaks ESP-IDF's fade ISR. */
    {
        DeviceState *ledc = qdev_new(TYPE_ESP32S3_LEDC);
        object_property_add_child(OBJECT(ss), "ledc", OBJECT(ledc));
        SysBusDevice *sbd = SYS_BUS_DEVICE(ledc);
        sysbus_realize_and_unref(sbd, &error_fatal);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_LEDC_BASE,
                                            sysbus_mmio_get_region(sbd, 0), 0);
        sysbus_connect_irq(sbd, 0,
                           qdev_get_gpio_in(intmatrix_dev, ETS_LEDC_INTR_SOURCE));
    }

    /* SPI1 controller (SPI Flash) */
    {
        ss->spi1.xts_aes = &ss->xts_aes;
        sysbus_realize(SYS_BUS_DEVICE(&ss->spi1), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->spi1), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_SPI1_BASE, mr, 0);
        if (blk) {
            esp32s3_init_spi_flash(ss, blk);
        }
        if (machine->ram_size > 0) {
            esp32s3_machine_init_psram(ss, (uint32_t) (machine->ram_size / MiB));
        }
    }

    /* (Extmem) Cache realization */
    {
        if (blk) {
            ss->cache.flash_blk = blk;
        }
        if (ss->psram) {
            ss->cache.psram = ss->psram;
        }
        ss->cache.xts_aes = &ss->xts_aes;
        sysbus_realize(SYS_BUS_DEVICE(&ss->cache), &error_fatal);
        if (ss->cache.psram_read_ns) {
            for (unsigned i = 0; i < ESP32S3_CPU_COUNT; i++) {
                ss->cpu[i].memory_access_ns = esp32s3_cache_access_ns;
                ss->cpu[i].memory_access_opaque = &ss->cache;
            }
        }
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->cache), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_EXTMEM_BASE, mr, 0);

        memory_region_add_subregion(sys_mem, memmap[ESP32S3_MEMREGION_DCACHE].base, &ss->cache.dcache);
        memory_region_add_subregion(sys_mem, memmap[ESP32S3_MEMREGION_ICACHE].base, &ss->cache.icache);
    }

    /* eFuses realization */
    {
        sysbus_realize(SYS_BUS_DEVICE(&ss->efuse), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->efuse), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_EFUSE_BASE, mr, 0);
        sysbus_connect_irq(SYS_BUS_DEVICE(&ss->efuse), 0,
                       qdev_get_gpio_in(intmatrix_dev, ETS_EFUSE_INTR_SOURCE));
    }

    /* System clock realization */
    {
        for (unsigned i = 0; i < ESP32S3_CPU_COUNT; i++) {
            ss->clock.cpus[i] = CPU(&ss->cpu[i]);
        }
        sysbus_realize(SYS_BUS_DEVICE(&ss->clock), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->clock), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_SYSTEM_BASE, mr, 0);
        /* Connect the IRQ lines to the interrupt matrix */
        for (int i = 0; i < ESP32S3_SYSTEM_CPU_INTR_COUNT; i++) {
            sysbus_connect_irq(SYS_BUS_DEVICE(&ss->clock), i,
                           qdev_get_gpio_in(intmatrix_dev, ETS_FROM_CPU_INTR0_SOURCE + i));
        }
    }
    /* Timer Groups realization */
    {
        sysbus_realize(SYS_BUS_DEVICE(&ss->timg[0]), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->timg[0]), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_TIMERGROUP0_BASE, mr, 0);
        /* Connect the T0 interrupt line to the interrupt matrix */
        qdev_connect_gpio_out_named(DEVICE(&ss->timg[0]), ESP32S3_T0_IRQ_INTERRUPT, 0,
                                    qdev_get_gpio_in(intmatrix_dev, ETS_TG0_T0_LEVEL_INTR_SOURCE));
        /* Connect the T1 interrupt line to the interrupt matrix */
        qdev_connect_gpio_out_named(DEVICE(&ss->timg[0]), ESP32S3_T1_IRQ_INTERRUPT, 0,
                                    qdev_get_gpio_in(intmatrix_dev, ETS_TG0_T1_LEVEL_INTR_SOURCE));
        /* Connect the Watchdog interrupt line to the interrupt matrix */
        qdev_connect_gpio_out_named(DEVICE(&ss->timg[0]), ESP32S3_WDT_IRQ_INTERRUPT, 0,
                                    qdev_get_gpio_in(intmatrix_dev, ETS_TG0_WDT_LEVEL_INTR_SOURCE));
    }
    {
        sysbus_realize(SYS_BUS_DEVICE(&ss->timg[1]), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->timg[1]), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_TIMERGROUP1_BASE, mr, 0);
        /* Connect the T0 interrupt line to the interrupt matrix */
        qdev_connect_gpio_out_named(DEVICE(&ss->timg[1]), ESP32S3_T0_IRQ_INTERRUPT, 0,
                                    qdev_get_gpio_in(intmatrix_dev, ETS_TG1_T0_LEVEL_INTR_SOURCE));
        /* Connect the T1 interrupt line to the interrupt matrix */
        qdev_connect_gpio_out_named(DEVICE(&ss->timg[1]), ESP32S3_T1_IRQ_INTERRUPT, 0,
                                    qdev_get_gpio_in(intmatrix_dev, ETS_TG1_T1_LEVEL_INTR_SOURCE));
        /* Connect the Watchdog interrupt line to the interrupt matrix */
        qdev_connect_gpio_out_named(DEVICE(&ss->timg[1]), ESP32S3_WDT_IRQ_INTERRUPT, 0,
                                    qdev_get_gpio_in(intmatrix_dev, ETS_TG1_WDT_LEVEL_INTR_SOURCE));
    }

    /* System timer */
    {
        sysbus_realize(SYS_BUS_DEVICE(&ss->systimer), &error_fatal);
        qdev_connect_gpio_out_named(DEVICE(&ss->rtc_cntl), "sleep", 0,
            qdev_get_gpio_in_named(DEVICE(&ss->systimer), "sleep", 0));
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->systimer), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_SYSTIMER_BASE, mr, 0);
        for (int i = 0; i < ESP_SYSTIMER_IRQ_COUNT; i++) {
            sysbus_connect_irq(SYS_BUS_DEVICE(&ss->systimer), i,
                           qdev_get_gpio_in(intmatrix_dev, ETS_SYSTIMER_TARGET0_EDGE_INTR_SOURCE + i));
        }
    }


    /* GPIO realization */
    {
        sysbus_realize(SYS_BUS_DEVICE(&ss->gpio), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->gpio), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_GPIO_BASE, mr, 0);
        sysbus_connect_irq(SYS_BUS_DEVICE(&ss->gpio), 0,
                           qdev_get_gpio_in(intmatrix_dev, ETS_GPIO_INTR_SOURCE));
        qdev_connect_gpio_out_named(DEVICE(&ss->gpio), ESP32S3_GPIO_WAKE, 0,
                                    qdev_get_gpio_in_named(DEVICE(&ss->rtc_cntl), ESP32S3_RTC_GPIO_WAKE, 0));
        for (int i = 0; i < ESP32S3_GPIO_RTC_PAD_COUNT; i++) {
            qdev_connect_gpio_out_named(DEVICE(&ss->gpio), ESP32S3_GPIO_RTC_PAD, i,
                                        qdev_get_gpio_in_named(DEVICE(&ss->rtc_cntl), ESP32S3_RTC_PAD, i));
        }
    }

    {
        qdev_realize(DEVICE(&ss->rng), &ss->periph_bus, &error_fatal);
        esp32s3_soc_add_periph_device(sys_mem, &ss->rng, ESP32S3_RNG_BASE);

    }


    /* GDMA Realization */
    {
        object_property_set_link(OBJECT(&ss->gdma), "soc_mr", OBJECT(sys_mem), &error_abort);
        sysbus_realize(SYS_BUS_DEVICE(&ss->gdma), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->gdma), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_GDMA_BASE, mr, 0);
        /* Connect the IRQs to the Interrupt Matrix */
        for (int i = 0; i < ESP32S3_GDMA_CHANNEL_COUNT; i++) {
            qdev_connect_gpio_out_named(DEVICE(&ss->gdma), ESP_GDMA_IRQ_IN_NAME, i,
                                        qdev_get_gpio_in(intmatrix_dev, ETS_DMA_IN_CH0_INTR_SOURCE + i));
            qdev_connect_gpio_out_named(DEVICE(&ss->gdma), ESP_GDMA_IRQ_OUT_NAME, i,
                                        qdev_get_gpio_in(intmatrix_dev, ETS_DMA_OUT_CH0_INTR_SOURCE + i));
        }
   }

    /* SHA realization */
    {
        ss->sha.parent.gdma = ESP_GDMA(&ss->gdma);
        sysbus_realize(SYS_BUS_DEVICE(&ss->sha), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->sha), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_SHA_BASE, mr, 0);
        sysbus_connect_irq(SYS_BUS_DEVICE(&ss->sha), 0,
                           qdev_get_gpio_in(intmatrix_dev, ETS_SHA_INTR_SOURCE));
    }

    /* AES realization */
    {
        ss->aes.parent.gdma = ESP_GDMA(&ss->gdma);
        sysbus_realize(SYS_BUS_DEVICE(&ss->aes), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->aes), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_AES_BASE, mr, 0);
        sysbus_connect_irq(SYS_BUS_DEVICE(&ss->aes), 0,
                           qdev_get_gpio_in(intmatrix_dev, ETS_AES_INTR_SOURCE));
    }
    /* RSA realization */
    {
        sysbus_realize(SYS_BUS_DEVICE(&ss->rsa), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->rsa), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_RSA_BASE, mr, 0);
        sysbus_connect_irq(SYS_BUS_DEVICE(&ss->rsa), 0,
                           qdev_get_gpio_in(intmatrix_dev, ETS_RSA_INTR_SOURCE));
    }
    /* PMS realization */
    {
        sysbus_realize(SYS_BUS_DEVICE(&ss->pms), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->pms), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_SENSITIVE_BASE, mr, 0);
    }

    /* HMAC realization */
    {
        ss->hmac.parent.efuse = ESP_EFUSE(&ss->efuse);
        qdev_realize(DEVICE(&ss->hmac), &ss->periph_bus, &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->hmac), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_HMAC_BASE, mr, 0);
    }


    /* Digital Signature realization */
    {
        ss->ds.parent.hmac = ESP_HMAC(&ss->hmac);
        ss->ds.parent.aes = ESP_AES(&ss->aes);
        ss->ds.parent.rsa = ESP_RSA(&ss->rsa);
        ss->ds.parent.sha = ESP_SHA(&ss->sha);
        qdev_realize(DEVICE(&ss->ds), &ss->periph_bus, &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->ds), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_DIGITAL_SIGNATURE_BASE, mr, 0);
    }
    /* XTS-AES realization */
    {
        ss->xts_aes.efuse = ESP_EFUSE(&ss->efuse);
        ss->xts_aes.clock = &ss->clock;
        qdev_realize(DEVICE(&ss->xts_aes), &ss->periph_bus, &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->xts_aes), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_AES_XTS_BASE, mr, 0);
    }

    /* RGB display realization; the X4 Pro has its own panel, keep it console 0 */
    if (object_dynamic_cast(OBJECT(machine), TYPE_X4PRO_MACHINE) ||
        object_dynamic_cast(OBJECT(machine), TYPE_X4CLASSIC_MACHINE) ||
        object_dynamic_cast(OBJECT(machine), TYPE_PICCO_MACHINE)) {
        object_unparent(OBJECT(&ss->rgb));
    } else {
        /* Give the internal RAM memory region to the display */
        ss->rgb.intram = dram;
        sysbus_realize(SYS_BUS_DEVICE(&ss->rgb), &error_fatal);
        MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(&ss->rgb), 0);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_FRAMEBUF_BASE, mr, 0);
        memory_region_add_subregion_overlap(sys_mem, esp32s3_memmap[ESP32S3_MEMREGION_FRAMEBUF].base, &ss->rgb.vram, 0);
    }

    /* eink-qemu: register models for peripherals the X4 Pro firmware polls */
    {
        DeviceState *sens = qdev_new("misc.esp32s3.sens");
        object_property_add_child(OBJECT(ss), "sens", OBJECT(sens));
        sysbus_realize_and_unref(SYS_BUS_DEVICE(sens), &error_fatal);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_SENS_BASE,
                                            sysbus_mmio_get_region(SYS_BUS_DEVICE(sens), 0), 1);
    }

    /*
     * eink-qemu: radio/analog blocks the Wi-Fi/PHY init reads back or polls.
     * The radio isn't emulated; these only let esp_wifi_start() return.
     */
    {
        static const struct {
            hwaddr base;
            uint32_t size;
            uint32_t off[4], mask[4];
            int n;
        } stubs[] = {
            /* Wi-Fi MAC: hal_init waits for bit 0 after a reset write */
            { 0x60033000, 0x1000, { 0xD14 }, { 1u << 0 }, 1 },
            /* Classic Stock programs 0x00/04/0c, then polls bit 15 at
             * 0x00 after language selection. Only model this small window. */
            { 0x60042000, 0x10, { 0 }, { BIT(15) }, 1 },
        };
        for (int i = 0; i < ARRAY_SIZE(stubs); i++) {
            if (stubs[i].base == 0x60042000 &&
                !object_dynamic_cast(OBJECT(machine), TYPE_X4CLASSIC_MACHINE)) {
                continue;
            }
            DeviceState *d = qdev_new("misc.esp32s3.regstub");
            QList *offs = qlist_new(), *masks = qlist_new();
            for (int j = 0; j < stubs[i].n; j++) {
                qlist_append_int(offs, stubs[i].off[j]);
                qlist_append_int(masks, stubs[i].mask[j]);
            }
            qdev_prop_set_uint32(d, "size", stubs[i].size);
            qdev_prop_set_array(d, "or-offsets", offs);
            qdev_prop_set_array(d, "or-masks", masks);
            sysbus_realize_and_unref(SYS_BUS_DEVICE(d), &error_fatal);
            memory_region_add_subregion_overlap(sys_mem, stubs[i].base,
                                                sysbus_mmio_get_region(SYS_BUS_DEVICE(d), 0), 1);
        }
    }

    {
        DeviceState *ble = qdev_new("misc.esp32s3.ble");
        object_property_add_child(OBJECT(ss), "ble", OBJECT(ble));
        bool classic = object_dynamic_cast(OBJECT(machine),
                                           TYPE_X4CLASSIC_MACHINE) != NULL;
        object_property_set_bool(OBJECT(ble), "wake-events", classic, &error_abort);
        sysbus_realize_and_unref(SYS_BUS_DEVICE(ble), &error_fatal);
        if (classic) {
            sysbus_connect_irq(SYS_BUS_DEVICE(ble), 0,
                               qdev_get_gpio_in(intmatrix_dev, ETS_RWBLE_INTR_SOURCE));
        }
        memory_region_add_subregion_overlap(sys_mem, 0x60031000,
                                            sysbus_mmio_get_region(SYS_BUS_DEVICE(ble), 0), 1);
    }

    /*
     * eink-qemu: radio. ana (regi2c master, sets the channel) and fe answer the
     * PHY calibration polls. With -nic user,model=esp32_wifi the MAC is emulated
     * with a fake AP ("PICSimLabWifi", open) bridged to that NIC, over the stub.
     */
    {
        DeviceState *d = qdev_new(TYPE_ESP32S3_ANA);
        sysbus_realize_and_unref(SYS_BUS_DEVICE(d), &error_fatal);
        memory_region_add_subregion_overlap(sys_mem, 0x6000E000,
                                            sysbus_mmio_get_region(SYS_BUS_DEVICE(d), 0), 1);
        d = qdev_new(TYPE_ESP32_FE);
        sysbus_realize_and_unref(SYS_BUS_DEVICE(d), &error_fatal);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_FE_BASE,
                                            sysbus_mmio_get_region(SYS_BUS_DEVICE(d), 0), 1);

        NICInfo *nd = qemu_find_nic_info(TYPE_ESP32_WIFI, false, NULL);
        if (nd) {
            d = qdev_new(TYPE_ESP32_WIFI);
            /*
             * Station MAC: with no efuse file, burn the NIC's MAC (mac=, default
             * 52:54:00:12:34:56) into the in-RAM efuse so a LAN sees a real one.
             */
            ESPEfuseState *ef = &ss->efuse.parent;
            if (ef->mirror) {
                uint8_t *mm = (uint8_t *)&((ESPEfuseBlocks *)ef->mirror)->rd_mac_spi_sys_0;
                for (int i = 0; i < 6; i++) {
                    mm[5 - i] = nd->macaddr.a[i];
                }
            }
            device_cold_reset(DEVICE(&ss->efuse));
            const uint8_t *m = (const uint8_t *)&ef->efuses.blocks.rd_mac_spi_sys_0;
            for (int i = 0; i < 6; i++) {
                ESP32_WIFI(d)->macaddr[i] = m[5 - i];
            }
            qdev_set_nic_properties(d, nd);
            sysbus_realize_and_unref(SYS_BUS_DEVICE(d), &error_fatal);
            memory_region_add_subregion_overlap(sys_mem, 0x60033000,
                                                sysbus_mmio_get_region(SYS_BUS_DEVICE(d), 0), 2);
            sysbus_connect_irq(SYS_BUS_DEVICE(d), 0,
                               qdev_get_gpio_in(intmatrix_dev, ETS_WIFI_MAC_INTR_SOURCE));
        }
    }

    /* eink-qemu: I2C0/I2C1 masters; board devices attach in x4pro_board_init */
    {
        static const hwaddr i2c_base[] = { DR_REG_I2C_EXT_BASE, DR_REG_I2C1_EXT_BASE };

        for (int i = 0; i < ARRAY_SIZE(i2c_base); i++) {
            DeviceState *i2c = qdev_new("esp32s3.i2c");
            g_autofree char *name = g_strdup_printf("i2c%d", i);

            object_property_add_child(OBJECT(ss), name, OBJECT(i2c));
            sysbus_realize_and_unref(SYS_BUS_DEVICE(i2c), &error_fatal);
            memory_region_add_subregion_overlap(sys_mem, i2c_base[i],
                                                sysbus_mmio_get_region(SYS_BUS_DEVICE(i2c), 0), 1);
            sysbus_connect_irq(SYS_BUS_DEVICE(i2c), 0,
                               qdev_get_gpio_in(intmatrix_dev, ETS_I2C_EXT0_INTR_SOURCE + i));
        }
    }

    {
        DeviceState *spi2 = qdev_new("ssi.esp32s3.gpspi");
        object_property_add_child(OBJECT(ss), "spi2", OBJECT(spi2));
        object_property_set_link(OBJECT(spi2), "gdma", OBJECT(&ss->gdma),
                                 &error_abort);
        sysbus_realize_and_unref(SYS_BUS_DEVICE(spi2), &error_fatal);
        memory_region_add_subregion_overlap(sys_mem, DR_REG_SPI2_BASE,
                                            sysbus_mmio_get_region(SYS_BUS_DEVICE(spi2), 0), 1);
        sysbus_connect_irq(SYS_BUS_DEVICE(spi2), 0,
                           qdev_get_gpio_in(intmatrix_dev, ETS_SPI2_INTR_SOURCE));
        if (object_dynamic_cast(OBJECT(machine), TYPE_X4PRO_MACHINE)) {
            x4pro_board_init(ss, spi2, blk);
        } else if (object_dynamic_cast(OBJECT(machine), TYPE_X4CLASSIC_MACHINE)) {
            x4classic_board_init(ss, spi2, blk);
        } else if (object_dynamic_cast(OBJECT(machine), TYPE_PICCO_MACHINE)) {
            picco_board_init(ss, spi2);
        }
    }

    esp32s3_soc_add_unimp_device(sys_mem, "esp32s3.rmt", DR_REG_RMT_BASE, 0x1000);
    esp32s3_soc_add_unimp_device(sys_mem, "esp32s3.iomux", DR_REG_IO_MUX_BASE, 0x2000);


    /* Recognize the SdSpi driver in the first app page of composed Classic
     * images. Do not scan filesystems or fall back to matching a bootloader.
     * Explicit selection takes precedence for other layouts and OTA slots. */
    if (blk && !ms->sd_spi_explicit &&
        object_dynamic_cast(OBJECT(machine), TYPE_X4CLASSIC_MACHINE)) {
        static const char marker[] = "[SdSpi] busWedged";
        uint8_t page[4096];

        if (blk_pread(blk, 0x10000, sizeof(page), page, 0) == 0 &&
            page[0] == 0xe9 && page[12] == 9 && page[13] == 0) {
            for (size_t i = 0; i + sizeof(marker) - 1 <= sizeof(page); i++) {
                if (!memcmp(page + i, marker, sizeof(marker) - 1)) {
                    ms->sd_spi = true;
                    break;
                }
            }
        }
    }

    DeviceState *spi_sd = NULL;
    if (ms->sd_spi) {
        /* X4 Classic Stock uses SPI3 with software CS on GPIO45.
         * CLK41, MOSI42 and MISO40 share the SDMMC slot pins. */
        DeviceState *spi3 = qdev_new("ssi.esp32s3.gpspi");
        object_property_add_child(OBJECT(ss), "spi3", OBJECT(spi3));
        object_property_set_link(OBJECT(spi3), "gdma", OBJECT(&ss->gdma),
                                 &error_abort);
        object_property_set_bool(OBJECT(spi3), "spi3", true, &error_abort);
        sysbus_realize_and_unref(SYS_BUS_DEVICE(spi3), &error_fatal);
        memory_region_add_subregion_overlap(sys_mem, 0x60025000,
            sysbus_mmio_get_region(SYS_BUS_DEVICE(spi3), 0), 1);
        sysbus_connect_irq(SYS_BUS_DEVICE(spi3), 0,
                           qdev_get_gpio_in(intmatrix_dev, ETS_SPI3_INTR_SOURCE));
        spi_sd = qdev_new("ssi-sd");
        ssi_realize_and_unref(spi_sd,
            (SSIBus *)qdev_get_child_bus(spi3, "spi"), &error_fatal);
        qdev_connect_gpio_out_named(DEVICE(&ss->gpio), ESP32S3_GPIO_OUT, 45,
            qdev_get_gpio_in_named(spi_sd, SSI_GPIO_CS, 0));
        qemu_set_irq(qdev_get_gpio_in_named(spi_sd, SSI_GPIO_CS, 0), 1);
    }
    esp32s3_machine_init_sd(ss, spi_sd);

    /* Need MMU initialized prior to ELF loading,
     * so that ELF gets loaded into virtual addresses
     */
    cpu_reset(CPU(&ss->cpu[0]));

    const char *load_elf_filename = NULL;
    if (machine->firmware) {
        load_elf_filename = machine->firmware;
    }
    if (machine->kernel_filename) {
        qemu_log("Warning: both -bios and -kernel arguments specified. Only loading the the -kernel file.\n");
        load_elf_filename = machine->kernel_filename;
    }

    if (load_elf_filename) {
        uint64_t elf_entry;
        uint64_t elf_lowaddr;
        int size = load_elf(load_elf_filename, NULL,
                               translate_phys_addr, &ss->cpu[0],
                               &elf_entry, &elf_lowaddr,
                               NULL, NULL, 0, EM_XTENSA, 0, 0);
        if (size < 0) {
            error_report("Error: could not load ELF file '%s'", load_elf_filename);
            exit(1);
        }

        if (elf_entry != XCHAL_RESET_VECTOR_PADDR) {
            // Since ROM is empty when loading elf file AND
            // PC value is 0x40000400 after reset
            // need to jump to elf entry point to run a programm
            uint8_t p[4];
            memcpy(p, &elf_entry, 4);
            uint8_t boot[] = {
                0x06, 0x01, 0x00,       /* j    1 */
                0x00,                   /* .literal_position */
                p[0], p[1], p[2], p[3], /* .literal elf_entry */
                                        /* 1: */
                0x01, 0xff, 0xff,       /* l32r a0, elf_entry */
                0xa0, 0x00, 0x00,       /* jx   a0 */
            };
            // Write boot function to reset-vector address (0x40000400) of the CPU 0
            rom_add_blob_fixed_as("boot", boot, sizeof(boot), XCHAL_RESET_VECTOR_PADDR, CPU(&ss->cpu[0])->as);
            ss->cpu[0].env.pc = XCHAL_RESET_VECTOR_PADDR;
        }
    } else {
        char *rom_binary = qemu_find_file(QEMU_FILE_TYPE_BIOS, "esp32s3_rev0_rom.bin");
        if (rom_binary == NULL) {
            error_report("Error: -bios argument not set, and ROM code binary not found (1)");
            exit(1);
        }

        int size = load_image_targphys_as(rom_binary, esp32s3_memmap[ESP32S3_MEMREGION_IROM].base, esp32s3_memmap[ESP32S3_MEMREGION_IROM].size, CPU(&ss->cpu[0])->as, NULL);
        if (size < 0) {
            error_report("Error: could not load ROM binary '%s'", rom_binary);
            exit(1);
        }
        if (qemu_wasm_boot_diagnostics_enabled()) {
            uint8_t rom_probe[8] = { 0 };
            uint8_t reset_probe[8] = { 0 };
            hwaddr rom_base = esp32s3_memmap[ESP32S3_MEMREGION_IROM].base;
            hwaddr reset_pc = ss->cpu[0].env.pc;
            MemTxResult rom_result;
            MemTxResult reset_result;

            rom_result = address_space_read(CPU(&ss->cpu[0])->as, rom_base,
                                            MEMTXATTRS_UNSPECIFIED,
                                            rom_probe, sizeof(rom_probe));
            reset_result = address_space_read(CPU(&ss->cpu[0])->as, reset_pc,
                                              MEMTXATTRS_UNSPECIFIED,
                                              reset_probe, sizeof(reset_probe));
            fprintf(stderr,
                    "WASM_ESP32S3_ROM loaded_bytes=%d map_base=0x%08" PRIx32
                    " map_size=0x%08" PRIx32 " reset_pc=0x%08" PRIx32
                    " core_reset0=0x%08" PRIx32
                    " core_reset1=0x%08" PRIx32
                    " cpu_halted=%d rom_tx=%d rom_bytes=%02x%02x%02x%02x"
                    " reset_tx=%d reset_bytes=%02x%02x%02x%02x\n",
                    size, (uint32_t)rom_base,
                    (uint32_t)esp32s3_memmap[ESP32S3_MEMREGION_IROM].size,
                    (uint32_t)reset_pc, (uint32_t)XCHAL_RESET_VECTOR0_VADDR,
                    (uint32_t)XCHAL_RESET_VECTOR1_VADDR,
                    CPU(&ss->cpu[0])->halted, rom_result, rom_probe[0],
                    rom_probe[1], rom_probe[2],
                    rom_probe[3], reset_result, reset_probe[0],
                    reset_probe[1], reset_probe[2], reset_probe[3]);
            fflush(stderr);
        }
        g_free(rom_binary);

        if (ESP32S3_CPU_COUNT > 1)
        {
            rom_binary = qemu_find_file(QEMU_FILE_TYPE_BIOS, "esp32s3_rev0_rom.bin");
            if (rom_binary == NULL) {
                error_report("Error: -bios argument not set, and ROM code binary not found (2)");
                exit(1);
            }

            size = load_image_targphys_as(rom_binary, esp32s3_memmap[ESP32S3_MEMREGION_IROM].base, esp32s3_memmap[ESP32S3_MEMREGION_IROM].size, CPU(&ss->cpu[1])->as, NULL);
            if (size < 0) {
                error_report("Error: could not load ROM binary '%s'", rom_binary);
                exit(1);
            }
            g_free(rom_binary);
        }
    }
}


static ram_addr_t esp32s3_fixup_ram_size(ram_addr_t requested_size)
{
    ram_addr_t size;
    if (requested_size == 0) {
        size = 0;
    } else if (requested_size <= 2 * MiB) {
        size = 2 * MiB;
    } else if (requested_size <= 4 * MiB ) {
        size = 4 * MiB;
    } else if (requested_size <= 8 * MiB ) {
        size = 8 * MiB;
    } else if (requested_size <= 16 * MiB ) {
        size = 16 * MiB;
    } else if (requested_size <= 32 * MiB ) {
        size = 32 * MiB;
    } else {
        qemu_log("RAM size larger than 32 MB not supported\n");
        size = 32 * MiB;
    }
    return size;
}

static DeviceState *x4pro_add_i2c(I2CBus *bus, const char *type, uint8_t addr)
{
    I2CSlave *dev = i2c_slave_new(type, addr);

    object_property_add_child(qdev_get_machine(), type, OBJECT(dev));
    i2c_slave_realize_and_unref(dev, bus, &error_fatal);
    return DEVICE(dev);
}

static void x4pro_add_bm8563(I2CBus *bus, int32_t utc_offset_minutes)
{
    I2CSlave *rtc = i2c_slave_new("bm8563", 0x51);

    object_property_set_int(OBJECT(rtc), "utc-offset-minutes",
                            utc_offset_minutes, &error_fatal);
    object_property_add_child(qdev_get_machine(), "bm8563", OBJECT(rtc));
    i2c_slave_realize_and_unref(rtc, bus, &error_fatal);
}

/* ESP-IDF NVS uses CRC32 seeded with UINT32_MAX and a 16-byte key.
 * Never infer a timezone from a torn page or an uncommitted/corrupt record. */
static bool x4pro_nvs_page_valid(const uint8_t *page)
{
    uint32_t state = ldl_le_p(page);

    return (state == 0xfffffffe || state == 0xfffffffc) &&
           page[8] == 0xfe &&
           (uint32_t)crc32(UINT32_MAX, page + 4, 24) ==
           (uint32_t)ldl_le_p(page + 28);
}

static bool x4pro_nvs_entry_valid(const uint8_t *entry)
{
    uint32_t crc = crc32(UINT32_MAX, entry, 4);

    return entry[2] == 1 &&
           (uint32_t)crc32(crc, entry + 8, 24) ==
           (uint32_t)ldl_le_p(entry + 4);
}

/* XTOS Licorice stores the RTC as local time, unlike stock 7.x and
 * CrossPoint, which keep the BM8563 in UTC. Read the small NVS partition from
 * the flash image and use fw/tz_min (+60 minutes when fw/dst is set). */
static int32_t x4pro_nvs_rtc_offset_minutes(BlockBackend *flash)
{
    enum { NVS_OFFSET = 0x9000, NVS_SIZE = 0x5000, NVS_PAGE = 4096,
           NVS_ENTRIES = 126 };
    uint8_t *nvs;
    int fw_index = -1;
    int32_t tz_min = 0;
    bool have_tz = false;
    bool dst = false;
    uint32_t ns_seq = 0, tz_seq = 0, dst_seq = 0;
    unsigned ns_entry = 0, tz_entry = 0, dst_entry = 0;

    if (!flash || blk_getlength(flash) < NVS_OFFSET + NVS_SIZE) {
        return 0;
    }
    nvs = g_malloc(NVS_SIZE);
    if (blk_pread(flash, NVS_OFFSET, NVS_SIZE, nvs, 0) != 0) {
        g_free(nvs);
        return 0;
    }

    /* Namespace entries (ns=0) are stable across the partition; discover the
     * fw index first so the following scan is independent of page order. */
    for (unsigned p = 0; p < NVS_SIZE / NVS_PAGE; p++) {
        uint8_t *page = nvs + p * NVS_PAGE;
        uint32_t seq = ldl_le_p(page + 4);
        if (!x4pro_nvs_page_valid(page)) {
            continue;
        }
        for (unsigned i = 0; i < NVS_ENTRIES;) {
            unsigned bitmap = (page[32 + i / 4] >> ((i % 4) * 2)) & 3;
            uint8_t *entry = page + 64 + i * 32;
            if (bitmap == 2 && entry[0] == 0 && entry[1] == 0x01 &&
                entry[24] != 0 && entry[24] != 0xff &&
                x4pro_nvs_entry_valid(entry) &&
                !strncmp((char *)entry + 8, "fw", 16) &&
                (fw_index < 0 || seq > ns_seq ||
                 (seq == ns_seq && i >= ns_entry))) {
                fw_index = entry[24];
                ns_seq = seq;
                ns_entry = i;
            }
            i += bitmap == 2 && entry[2] ? entry[2] : 1;
        }
    }
    if (fw_index < 0) {
        g_free(nvs);
        return 0;
    }

    for (unsigned p = 0; p < NVS_SIZE / NVS_PAGE; p++) {
        uint8_t *page = nvs + p * NVS_PAGE;
        uint32_t seq = ldl_le_p(page + 4);
        if (!x4pro_nvs_page_valid(page)) {
            continue;
        }
        for (unsigned i = 0; i < NVS_ENTRIES;) {
            unsigned bitmap = (page[32 + i / 4] >> ((i % 4) * 2)) & 3;
            uint8_t *entry = page + 64 + i * 32;
            if (bitmap == 2 && entry[0] == fw_index &&
                x4pro_nvs_entry_valid(entry)) {
                const char *key = (char *)entry + 8;
                if (!strncmp(key, "tz_min", 16) &&
                    (entry[1] == 0x01 || entry[1] == 0x02 ||
                     entry[1] == 0x04 || entry[1] == 0x08 ||
                     entry[1] == 0x11 || entry[1] == 0x12 ||
                     entry[1] == 0x14 || entry[1] == 0x18) &&
                    (!have_tz || seq > tz_seq ||
                     (seq == tz_seq && i >= tz_entry))) {
                    unsigned bytes = entry[1] & 0x0f;
                    uint64_t raw = 0;
                    for (unsigned b = 0; b < bytes; b++) {
                        raw |= (uint64_t)entry[24 + b] << (8 * b);
                    }
                    int64_t value = raw;
                    if (entry[1] & 0x10) {
                        if (bytes < sizeof(raw)) {
                            value = (int64_t)(raw << (64 - bytes * 8)) >>
                                    (64 - bytes * 8);
                        } else {
                            value = (int64_t)raw;
                        }
                    } else if (raw > INT32_MAX) {
                        i += entry[2] ? entry[2] : 1;
                        continue;
                    }
                    if (value < -14 * 60 || value > 14 * 60) {
                        i += entry[2] ? entry[2] : 1;
                        continue;
                    }
                    tz_min = value;
                    have_tz = true;
                    tz_seq = seq;
                    tz_entry = i;
                } else if (!strncmp(key, "dst", 16) &&
                           (entry[1] == 0x01 || entry[1] == 0x11) &&
                           (dst_seq < seq || (dst_seq == seq && i >= dst_entry))) {
                    dst = entry[24] != 0;
                    dst_seq = seq;
                    dst_entry = i;
                }
            }
            i += bitmap == 2 && entry[2] ? entry[2] : 1;
        }
    }
    g_free(nvs);

    /* Ignore malformed values instead of applying an implausible clock shift. */
    if (!have_tz) {
        return 0;
    }
    return CLAMP(tz_min + (dst ? 60 : 0), -14 * 60, 14 * 60);
}

/* The keys hold Power after a cold power-on, or after a wake by the Power pad. */
static void x4pro_connect_boot(Esp32s3SocState *ss, DeviceState *keys)
{
    for (int i = 0; i < 2; i++) {
        qdev_connect_gpio_out_named(DEVICE(&ss->rtc_cntl), ESP32S3_RTC_BOOT, i,
                                    qdev_get_gpio_in_named(keys, "boot", i));
    }
}

/*
 * Xteink X4 Pro board: UC8279/UC8179 panel on GPSPI2 (CS 13, DC 18, RST 14,
 * BUSY_N 6 through GPIO; SCLK 12 and SDA 11 also bit-banged for reads), the
 * Up/Down/Power keys (GPIO 0/7/3), and on I2C0 (SDA 39, SCL 38) the GT911
 * touch (INT 10, RST 4, power enable GPIO2 active-low), BM8563 RTC and
 * CW2017 gauge.
 */
static void x4pro_board_init(Esp32s3SocState *ss, DeviceState *spi2,
                             BlockBackend *flash)
{
    Esp32s3MachineState *machine = ESP32S3_MACHINE(qdev_get_machine());
    DeviceState *gpio = DEVICE(&ss->gpio);
    SSIBus *bus = (SSIBus *)qdev_get_child_bus(spi2, "spi");
    DeviceState *panel = qdev_new(machine->ssd1677 ? "ssd1677" :
                                  machine->uc8279_68 ? "uc8279-68" : "uc8179");
    qdev_set_id(panel, g_strdup("panel"), &error_fatal);
    ssi_realize_and_unref(panel, bus, &error_fatal);

    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 13, qdev_get_gpio_in_named(panel, SSI_GPIO_CS, 0));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 18, qdev_get_gpio_in_named(panel, "dc", 0));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 14, qdev_get_gpio_in_named(panel, "rst", 0));
    qdev_connect_gpio_out_named(panel, "busy", 0, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 6));
    /* UC8179/UC8279 BUSY_N idles high; SSD1677 BUSY idles low. */
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 6),
                 machine->ssd1677 ? 0 : 1);
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 12, qdev_get_gpio_in_named(panel, "sclk", 0));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 11, qdev_get_gpio_in_named(panel, "sda", 0));
    qdev_connect_gpio_out_named(panel, "sda-out", 0, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 11));
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 11), 1);

    DeviceState *keys = qdev_new("x4pro-keys");
    object_property_add_child(qdev_get_machine(), "x4pro-keys", OBJECT(keys));
    /* Factory V7.6.8 checks Power about 2.1 s after boot and needs 600 ms
     * of observed hold. Release shortly after that gate: some reader firmware
     * treats a longer synthetic boot hold as a long Power press and sleeps. */
    object_property_set_uint(OBJECT(keys), "power-boot-ms", 2800,
                            &error_abort);
    static const int key_pins[] = { 0, 7, 3 };
    for (int k = 0; k < ARRAY_SIZE(key_pins); k++) {
        qdev_connect_gpio_out(keys, k, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, key_pins[k]));
    }
    x4pro_connect_boot(ss, keys);
    sysbus_realize_and_unref(SYS_BUS_DEVICE(keys), &error_fatal);

    DeviceState *i2c0 = DEVICE(object_resolve_path_component(OBJECT(ss), "i2c0"));
    I2CBus *i2c = I2C_BUS(qdev_get_child_bus(i2c0, "i2c"));
    DeviceState *touch = x4pro_add_i2c(i2c, "gt911", 0x5d);
    x4pro_add_bm8563(i2c, x4pro_nvs_rtc_offset_minutes(flash));
    x4pro_add_i2c(i2c, "cw2017", 0x63);
    qdev_connect_gpio_out_named(touch, "int", 0, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 10));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 2,
                                qemu_irq_invert(qdev_get_gpio_in_named(touch, "power", 0)));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 4, qdev_get_gpio_in_named(touch, "rst", 0));
    /* The X4 Pro charger-status input is active-high on GPIO21. USB host
     * connectivity in QEMU must not float this pin high and falsely report a
     * charging session; default to the board's idle/not-charging level. */
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 21), 0);
}

/*
 * Xteink X4 Classic: ESP32-S3, 800x480 SPI panel. Display pins are
 * SCLK=12, MOSI=11, CS=13, DC=14, RST=10, BUSY=18. Seven active-low
 * keys: Up=GPIO0, Down=GPIO7, Left=GPIO5, Right=GPIO2, Confirm=GPIO8,
 * Back=GPIO9, Power=GPIO3. No touch controller or front light.
 * GPIO1 is the active-high power latch; GPIO6 is the active-low SD power
 * enable. The SD card remains attached to the virtual SD bus, as in the
 * existing working X4 Pro path; GPIO6 is not used to hot-remove the device.
 */
static void x4classic_board_init(Esp32s3SocState *ss, DeviceState *spi2,
                                 BlockBackend *flash)
{
    Esp32s3MachineState *machine = ESP32S3_MACHINE(qdev_get_machine());
    DeviceState *gpio = DEVICE(&ss->gpio);
    SSIBus *bus = (SSIBus *)qdev_get_child_bus(spi2, "spi");
    DeviceState *panel = qdev_new(machine->ssd1677 ? "ssd1677" :
                                  machine->uc8279_68 ? "uc8279-68" : "uc8179");
    qdev_set_id(panel, g_strdup("panel"), &error_fatal);
    ssi_realize_and_unref(panel, bus, &error_fatal);

    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 13, qdev_get_gpio_in_named(panel, SSI_GPIO_CS, 0));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 14, qdev_get_gpio_in_named(panel, "dc", 0));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 10, qdev_get_gpio_in_named(panel, "rst", 0));
    qdev_connect_gpio_out_named(panel, "busy", 0, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 18));
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 18), 1);
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 12, qdev_get_gpio_in_named(panel, "sclk", 0));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 11, qdev_get_gpio_in_named(panel, "sda", 0));
    qdev_connect_gpio_out_named(panel, "sda-out", 0, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 11));
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 11), 1);

    DeviceState *keys = qdev_new("x4classic-keys");
    object_property_add_child(qdev_get_machine(), "x4classic-keys", OBJECT(keys));
    static const int key_pins[] = { 0, 7, 5, 2, 8, 9, 3 };
    for (int k = 0; k < ARRAY_SIZE(key_pins); k++) {
        qdev_connect_gpio_out(keys, k, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, key_pins[k]));
    }
    x4pro_connect_boot(ss, keys);
    sysbus_realize_and_unref(SYS_BUS_DEVICE(keys), &error_fatal);

    /* Board rails / unused discrete status inputs. */
    /* GPIO4 is an unused input on this revision; keep it pulled high. */
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 4), 1);
    /* The firmware treats a low charger-status input as the normal idle state. */
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 21), 0);
    DeviceState *i2c0 = DEVICE(object_resolve_path_component(OBJECT(ss), "i2c0"));
    I2CBus *i2c = I2C_BUS(qdev_get_child_bus(i2c0, "i2c"));
    x4pro_add_bm8563(i2c, x4pro_nvs_rtc_offset_minutes(flash));
    x4pro_add_i2c(i2c, "qmi8658", 0x6b);
    x4pro_add_i2c(i2c, "cw2017", 0x63);
}

static char *x4pro_get_panel(Object *obj, Error **errp)
{
    Esp32s3MachineState *s = ESP32S3_MACHINE(obj);

    return g_strdup(s->ssd1677 ? "ssd1677" :
                     s->uc8279_68 ? "uc8279-68" : "uc8179");
}

static void x4pro_set_panel(Object *obj, const char *value, Error **errp)
{
    Esp32s3MachineState *s = ESP32S3_MACHINE(obj);

    if (strcmp(value, "ssd1677") && strcmp(value, "uc8179") &&
        strcmp(value, "uc8279-68")) {
        error_setg(errp, "X4 Pro panel must be ssd1677, uc8179 or uc8279-68");
        return;
    }
    s->ssd1677 = !strcmp(value, "ssd1677");
    s->uc8279_68 = !strcmp(value, "uc8279-68");
}

static char *x4classic_get_panel(Object *obj, Error **errp)
{
    Esp32s3MachineState *s = ESP32S3_MACHINE(obj);
    return g_strdup(s->ssd1677 ? "ssd1677" :
                     s->uc8279_68 ? "uc8279-68" : "uc8179");
}

static void x4classic_set_panel(Object *obj, const char *value, Error **errp)
{
    Esp32s3MachineState *s = ESP32S3_MACHINE(obj);
    if (strcmp(value, "ssd1677") && strcmp(value, "uc8179") &&
        strcmp(value, "uc8279-68")) {
        error_setg(errp, "X4 Classic panel must be ssd1677, uc8179 or uc8279-68");
        return;
    }
    s->ssd1677 = !strcmp(value, "ssd1677");
    s->uc8279_68 = !strcmp(value, "uc8279-68");
}

static bool x4classic_get_sd_spi(Object *obj, Error **errp)
{
    return ESP32S3_MACHINE(obj)->sd_spi;
}

static void x4classic_set_sd_spi(Object *obj, bool value, Error **errp)
{
    ESP32S3_MACHINE(obj)->sd_spi_explicit = true;
    ESP32S3_MACHINE(obj)->sd_spi = value;
}

static char *x4classic_get_gpio_trace_mask(Object *obj, Error **errp)
{
    Esp32s3MachineState *s = ESP32S3_MACHINE(obj);

    return g_strdup_printf("0x%" PRIx64, s->gpio_trace_mask);
}

static void x4classic_set_gpio_trace_mask(Object *obj, const char *value,
                                          Error **errp)
{
    Esp32s3MachineState *s = ESP32S3_MACHINE(obj);
    uint64_t mask;

    if (qemu_strtou64(value, NULL, 0, &mask) < 0) {
        error_setg(errp, "X4 Classic GPIO trace mask must be an unsigned integer");
        return;
    }
    s->gpio_trace_mask = mask;
}

static void x4classic_machine_class_init(ObjectClass *oc, const void *data)
{
    static GlobalProperty globals[] = {
        { "ssi_psram", "is_octal", "true" },
        { TYPE_ESP32S3_CACHE, "psram-read-ns", "305" },
        { TYPE_ESP32S3_CACHE, "psram-write-ns", "390" },
        { TYPE_ESP32S3_CACHE, "psram-read-tail-ns", "170" },
        { TYPE_ESP32S3_CACHE, "psram-read-cycles", "8" },
        { TYPE_ESP32S3_CACHE, "psram-write-cycles", "4" },
        { "xtensa-cpu", "cost-rom-ns", "4" },
        { "xtensa-cpu", "cost-sram-ns", "4" },
        { "xtensa-cpu", "cost-flash-ns", "4" },
        { "xtensa-cpu", "cost-load", "1" },
        { "xtensa-cpu", "cost-mul", "5" },
        { "xtensa-cpu", "cost-div", "47" },
        { "xtensa-cpu", "cost-branch", "6" },
        { "xtensa-cpu", "cost-call", "12" },
        { "xtensa-cpu", "cost-fpu", "2" },
        { "xtensa-cpu", "cost-fma", "16" },
        { "xtensa-cpu", "cost-clock-scaling", "true" },
        { "ssi.esp32s3.gpspi", "transaction-overhead-ns", "650" },
        { "ssi.esp32s3.gpspi", "transaction-overhead-clocks", "2" },
        { "dwc_sdmmc", "timing", "true" },
        { "dwc_sdmmc", "read-latency-us", "315" },
        { "dwc_sdmmc", "read-ramp-us", "13" },
        { "dwc_sdmmc", "write-latency-us", "900" },
        { "dwc_sdmmc", "write-tail-us", "16" },
    };
    MachineClass *mc = MACHINE_CLASS(oc);
    mc->desc = "Xteink X4 Classic (ESP32-S3R8, buttons-only e-paper)";
    mc->default_ram_size = 8 * MiB;
    compat_props_add(mc->compat_props, globals, ARRAY_SIZE(globals));
    object_class_property_add_str(oc, "panel", x4classic_get_panel, x4classic_set_panel);
    object_class_property_add_bool(oc, "sd-spi", x4classic_get_sd_spi,
                                   x4classic_set_sd_spi);
    object_class_property_set_description(oc, "sd-spi",
        "Connect the X4 Classic card to SPI3 instead of SDMMC (default auto)");
    object_class_property_add_str(oc, "gpio-trace-mask",
                                  x4classic_get_gpio_trace_mask,
                                  x4classic_set_gpio_trace_mask);
    object_class_property_set_description(oc, "panel", "Panel: uc8279-68 (default), uc8179 or ssd1677");
}

static void x4pro_machine_instance_init(Object *obj)
{
    Esp32s3MachineState *s = ESP32S3_MACHINE(obj);
    s->ssd1677 = false;
    s->uc8279_68 = true;
}

static void x4pro_machine_class_init(ObjectClass *oc, const void *data)
{
    static GlobalProperty x4pro_globals[] = {
        { "ssi_psram", "is_octal", "true" },
        { TYPE_ESP32S3_CACHE, "psram-read-ns", "305" },
        { TYPE_ESP32S3_CACHE, "psram-write-ns", "390" },
        { TYPE_ESP32S3_CACHE, "psram-read-tail-ns", "170" },
        { TYPE_ESP32S3_CACHE, "psram-read-cycles", "8" },
        { TYPE_ESP32S3_CACHE, "psram-write-cycles", "4" },
        /* Same diagnostic image on the reader and QEMU: x4cal/README.md. */
        { "xtensa-cpu", "cost-rom-ns", "4" },
        { "xtensa-cpu", "cost-sram-ns", "4" },
        { "xtensa-cpu", "cost-flash-ns", "4" },
        { "xtensa-cpu", "cost-load", "1" },
        { "xtensa-cpu", "cost-mul", "5" },
        { "xtensa-cpu", "cost-div", "47" },
        { "xtensa-cpu", "cost-branch", "6" },
        { "xtensa-cpu", "cost-call", "12" },
        { "xtensa-cpu", "cost-fpu", "2" },
        { "xtensa-cpu", "cost-fma", "16" },
        { "xtensa-cpu", "cost-clock-scaling", "true" },
        { "ssi.esp32s3.gpspi", "transaction-overhead-ns", "650" },
        { "ssi.esp32s3.gpspi", "transaction-overhead-clocks", "2" },
        { "dwc_sdmmc", "timing", "true" },
        { "dwc_sdmmc", "read-latency-us", "315" },
        { "dwc_sdmmc", "read-ramp-us", "13" },
        { "dwc_sdmmc", "write-latency-us", "900" },
        { "dwc_sdmmc", "write-tail-us", "16" },
    };
    MachineClass *mc = MACHINE_CLASS(oc);
    mc->desc = "Xteink X4 Pro (ESP32-S3R8, UC8279 rev 0x68 e-paper)";
    mc->default_ram_size = 8 * MiB;
    compat_props_add(mc->compat_props, x4pro_globals, ARRAY_SIZE(x4pro_globals));
    object_class_property_add_str(oc, "panel", x4pro_get_panel, x4pro_set_panel);
    object_class_property_set_description(oc, "panel",
                                         "Panel: uc8279-68 (default), uc8179 or ssd1677");
}

/* BOOX Picco: SSD1677, SDMMC, and a shared I2C peripheral bus. */
static void picco_board_init(Esp32s3SocState *ss, DeviceState *spi2)
{
    DeviceState *gpio = DEVICE(&ss->gpio);
    SSIBus *bus = (SSIBus *)qdev_get_child_bus(spi2, "spi");
    DeviceState *panel = qdev_new("ssd1677");
    qdev_set_id(panel, g_strdup("panel"), &error_fatal);
    ssi_realize_and_unref(panel, bus, &error_fatal);
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 18, qdev_get_gpio_in_named(panel, SSI_GPIO_CS, 0));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 17, qdev_get_gpio_in_named(panel, "dc", 0));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 16, qdev_get_gpio_in_named(panel, "rst", 0));
    qdev_connect_gpio_out_named(panel, "busy", 0, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 15));
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 15), 0);
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 48, qdev_get_gpio_in_named(panel, "sclk", 0));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 47, qdev_get_gpio_in_named(panel, "sda", 0));
    qdev_connect_gpio_out_named(panel, "sda-out", 0, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 47));

    DeviceState *keys = qdev_new("x4pro-keys");
    object_property_add_child(qdev_get_machine(), "picco-keys", OBJECT(keys));
    static const int key_pins[] = { 21, 9, 2 };
    for (int k = 0; k < ARRAY_SIZE(key_pins); k++) {
        qdev_connect_gpio_out(keys, k, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, key_pins[k]));
    }
    x4pro_connect_boot(ss, keys);
    sysbus_realize_and_unref(SYS_BUS_DEVICE(keys), &error_fatal);
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 5), 1);
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 6), 0);
    qemu_set_irq(qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 38), 0);

    DeviceState *i2c0 = DEVICE(object_resolve_path_component(OBJECT(ss), "i2c0"));
    I2CBus *i2c = I2C_BUS(qdev_get_child_bus(i2c0, "i2c"));
    x4pro_add_i2c(i2c, "bm8563", 0x51);
    x4pro_add_i2c(i2c, "qmi8658", 0x6a);
    x4pro_add_i2c(i2c, "sgm41562", 0x03);
    DeviceState *touch = x4pro_add_i2c(i2c, "tma525c", 0x24);
    qdev_connect_gpio_out_named(touch, "int", 0, qdev_get_gpio_in_named(gpio, ESP32S3_GPIO_IN, 11));
    qdev_connect_gpio_out_named(gpio, ESP32S3_GPIO_OUT, 10, qdev_get_gpio_in_named(touch, "rst", 0));
}

static void picco_machine_class_init(ObjectClass *oc, const void *data)
{
    static GlobalProperty globals[] = {
        { "ssi_psram", "is_octal", "true" },
        { "tma525c", "invert-x", "true" },
        { "tma525c", "invert-y", "true" },
    };
    MachineClass *mc = MACHINE_CLASS(oc);
    mc->desc = "BOOX Picco (ESP32-S3, SSD1677 e-paper)";
    mc->default_ram_size = 8 * MiB;
    compat_props_add(mc->compat_props, globals, ARRAY_SIZE(globals));
}

static const TypeInfo picco_info = {
    .name = TYPE_PICCO_MACHINE,
    .parent = TYPE_ESP32S3_MACHINE,
    .class_init = picco_machine_class_init,
};

static void x4classic_machine_instance_init(Object *obj)
{
    Esp32s3MachineState *s = ESP32S3_MACHINE(obj);
    s->ssd1677 = false;
    s->uc8279_68 = true;
}

static const TypeInfo x4classic_info = {
    .name = TYPE_X4CLASSIC_MACHINE,
    .parent = TYPE_ESP32S3_MACHINE,
    .class_init = x4classic_machine_class_init,
    .instance_init = x4classic_machine_instance_init,
};

static const TypeInfo x4pro_info = {
    .name = TYPE_X4PRO_MACHINE,
    .parent = TYPE_ESP32S3_MACHINE,
    .class_init = x4pro_machine_class_init,
    .instance_init = x4pro_machine_instance_init,
};

/* Initialize machine type */
static void esp32s3_machine_class_init(ObjectClass *oc, const void *data)
{
    MachineClass *mc = MACHINE_CLASS(oc);
    mc->desc = "Espressif ESP32S3 machine";
    mc->init = esp32s3_machine_init;
    /* ESP32-S3 boards must default to the ESP32-S3 Xtensa core, not dc232b. */
    mc->default_cpu_type = TYPE_ESP32S3_CPU;
    mc->max_cpus = 2;
    mc->default_cpus = 2;
    mc->default_ram_size = 0;
}

static const TypeInfo esp32s3_info = {
    .name = TYPE_ESP32S3_MACHINE,
    .parent = TYPE_MACHINE,
    .instance_size = sizeof(Esp32s3MachineState),
    .class_init = esp32s3_machine_class_init,
};

static void esp32s3_machine_type_init(void)
{
    type_register_static(&esp32s3_info);
    type_register_static(&x4pro_info);
    type_register_static(&x4classic_info);
    type_register_static(&picco_info);
}

type_init(esp32s3_machine_type_init);
