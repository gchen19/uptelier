# Writes where Vivado placed the cells of the open design, and its slowest
# paths, to a small text file that Uptelier shows as a floorplan.
#
# In Vivado, with a placed or routed design open:
#
#   source /path/to/hearthbay/scripts/vivado-floorplan.tcl
#   uptelier_floorplan                      ;# <top>.floorplan in this folder
#   uptelier_floorplan build/chip.floorplan ;# or another place
#   uptelier_floorplan "" 100               ;# with the 100 slowest paths (50)
#
# or at the end of a build script, after place_design or route_design. It only
# reads the design. The file holds names of cells and places, one record a line,
# fields between tabs:
#
#   info    tool|design|part|unplaced  value
#   grid    columns  rows                      in tiles, row 0 at the top
#   tile    type  column  first-row  step  n   tiles that have sites, in runs
#   region  name  column0  row0  column1  row1 clock regions
#   cell    name  type  column  row  site  sites  bel  loc  tile-type
#   path    slack  group  start  end  requirement  delay  levels
#   hop     cell  pin                          the cells along the path above it
#   end

namespace eval ::uptelier {
  # The property of many objects as a list. For one object Vivado gives the
  # bare value, which is no list when a name has a space or a bracket in it.
  proc props {name objects} {
    if {[llength $objects] == 0} { return {} }
    if {[llength $objects] == 1} { return [list [get_property -quiet $name [lindex $objects 0]]] }
    return [get_property -quiet $name $objects]
  }
  proc record {out args} {
    set fields {}
    foreach a $args { lappend fields [string map [list \t { } \n { } \r { }] $a] }
    puts $out [join $fields \t]
  }
}

proc uptelier_floorplan {{file ""} {paths 50}} {
  if {[catch {current_design} design] || $design eq ""} { error "Open a placed design first (open_run impl_1, or open_checkpoint)." }
  set top [get_property -quiet TOP $design]
  if {$top eq ""} { set top [get_property NAME $design] }
  if {$file eq ""} { set file "$top.floorplan" }
  set cells [get_cells -quiet -hierarchical -filter {IS_PRIMITIVE && LOC != ""}]
  # Before placement, pins fixed in the constraints already have a place.
  set free [get_cells -quiet -hierarchical -filter {IS_PRIMITIVE && LOC != "" && !IS_LOC_FIXED}]
  set waiting [get_cells -quiet -hierarchical -filter {IS_PRIMITIVE && LOC == "" && REF_NAME != GND && REF_NAME != VCC}]
  if {[llength $cells] == 0 || ([llength $free] == 0 && [llength $waiting] > 0)} { error "This design is not placed yet. Run place_design first." }

  # Written beside it and moved, so that a viewer never sees half of it.
  set part "$file.part"
  set out [open $part w]
  fconfigure $out -encoding utf-8 -translation lf
  if {[catch {::uptelier::write $out $design $top $cells $paths} message options]} {
    close $out
    file delete $part
    return -options $options $message
  }
  close $out
  file rename -force $part $file
  puts "Uptelier: $message to [file normalize $file]"
  return $file
}

# Its name from before Uptelier.
proc hearthbay_floorplan {args} { uplevel 1 [list uptelier_floorplan {*}$args] }

proc ::uptelier::write {out design top cells paths} {
  record $out uptelier-floorplan 1
  record $out info tool "Vivado [version -short]"
  record $out info design $top
  record $out info part [get_property -quiet PART $design]
  record $out info unplaced [llength [get_cells -quiet -hierarchical -filter {IS_PRIMITIVE && LOC == "" && REF_NAME != GND && REF_NAME != VCC}]]

  # The chip: one line for each run of the same tile in a column.
  set tiles [get_tiles -quiet -filter {NUM_SITES > 0}]
  array set column {}
  array set row {}
  array set type {}
  array set rows {}
  set w 0
  set h 0
  foreach n [props NAME $tiles] t [props TYPE $tiles] x [props GRID_POINT_X $tiles] y [props GRID_POINT_Y $tiles] {
    set column($n) $x
    set row($n) $y
    set type($n) $t
    lappend rows($x,$t) $y
    if {$x >= $w} { set w [expr {$x + 1}] }
    if {$y >= $h} { set h [expr {$y + 1}] }
  }
  record $out grid $w $h
  foreach key [lsort -dictionary [array names rows]] {
    set c [string first , $key]
    set x [string range $key 0 [expr {$c - 1}]]
    set t [string range $key [expr {$c + 1}] end]
    set first ""
    foreach y [lsort -integer $rows($key)] {
      if {$first eq ""} { set first $y; set last $y; set step 0; set n 1; continue }
      if {$step == 0} { set step [expr {$y - $last}] }
      if {$y - $last == $step} { set last $y; incr n; continue }
      record $out tile $t $x $first $step $n
      set first $y; set last $y; set step 0; set n 1
    }
    record $out tile $t $x $first $step $n
  }
  foreach region [get_clock_regions -quiet] {
    if {[catch {get_tiles -quiet -of_objects $region} inside] || [llength $inside] == 0} { continue }
    set xs [lsort -integer [props GRID_POINT_X $inside]]
    set ys [lsort -integer [props GRID_POINT_Y $inside]]
    record $out region [get_property NAME $region] [lindex $xs 0] [lindex $ys 0] [lindex $xs end] [lindex $ys end]
  }

  # The cells. Which site of its tile, counted from the left or from below.
  array set place {}
  set count 0
  foreach name [props NAME $cells] ref [props REF_NAME $cells] loc [props LOC $cells] bel [props BEL $cells] {
    if {![info exists place($loc)]} {
      set place($loc) {}
      set tile [get_tiles -quiet -of_objects [get_sites -quiet $loc]]
      set t [get_property -quiet NAME $tile]
      if {$t ne "" && [info exists column($t)]} {
        # Of its own kind: a block RAM's tile has one RAMB36 and two RAMB18.
        set kind [lindex [split $loc _] 0]
        set sites {}
        foreach s [props NAME [get_sites -quiet -of_objects $tile]] { if {[lindex [split $s _] 0] eq $kind} { lappend sites $s } }
        set sites [lsort -dictionary $sites]
        set place($loc) [list $column($t) $row($t) [lsearch -exact $sites $loc] [llength $sites] $type($t)]
      }
    }
    if {[llength $place($loc)] == 0} { continue }
    lassign $place($loc) x y i n t
    record $out cell $name $ref $x $y [expr {$i < 0 ? 0 : $i}] [expr {$n < 1 ? 1 : $n}] $bel $loc $t
    incr count
  }

  set found 0
  if {$paths > 0 && ![catch {get_timing_paths -quiet -setup -max_paths $paths} list]} {
    foreach p $list {
      record $out path [get_property -quiet SLACK $p] [get_property -quiet GROUP $p] [get_property -quiet STARTPOINT_PIN $p] [get_property -quiet ENDPOINT_PIN $p] \
        [get_property -quiet REQUIREMENT $p] [get_property -quiet DATAPATH_DELAY $p] [get_property -quiet LOGIC_LEVELS $p]
      set pins [get_pins -quiet -of_objects $p]
      foreach cell [props PARENT_CELL $pins] pin [props REF_PIN_NAME $pins] { record $out hop $cell $pin }
      incr found
    }
  }
  record $out end
  return "$count cells and $found paths"
}
