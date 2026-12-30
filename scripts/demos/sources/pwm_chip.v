// Eight PWM outputs, set over SPI: 16 bits a frame, {channel[3:0], 4'b0, duty[7:0]}.
module pwm_chip (
  input  wire       clk, rst_n,
  input  wire       sclk, cs_n, mosi,
  output wire       miso,
  output reg  [7:0] pwm);
  reg [2:0] sck_s; reg [1:0] cs_s, si_s;
  reg [15:0] sh; reg [3:0] bits;
  reg [7:0] duty [0:7]; reg [7:0] shadow [0:7];
  reg [7:0] cnt; reg [3:0] pre;
  wire rise = sck_s[1] & ~sck_s[2];
  assign miso = sh[15];
  integer i;
  always @(posedge clk or negedge rst_n)
    if (!rst_n) begin
      sck_s <= 0; cs_s <= 2'b11; si_s <= 0; sh <= 0; bits <= 0; cnt <= 0; pre <= 0; pwm <= 0;
      for (i = 0; i < 8; i = i + 1) begin duty[i] <= 0; shadow[i] <= 0; end
    end else begin
      sck_s <= {sck_s[1:0], sclk}; cs_s <= {cs_s[0], cs_n}; si_s <= {si_s[0], mosi};
      if (cs_s[1]) bits <= 0;
      else if (rise) begin
        sh <= {sh[14:0], si_s[1]}; bits <= bits + 1;
        if (bits == 15) shadow[sh[13:11]] <= {sh[6:0], si_s[1]};
      end
      pre <= pre + 1;
      if (&pre) begin
        cnt <= cnt + 1;
        if (&cnt) for (i = 0; i < 8; i = i + 1) duty[i] <= shadow[i];
      end
      for (i = 0; i < 8; i = i + 1) pwm[i] <= cnt < duty[i];
    end
endmodule
