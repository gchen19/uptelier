# Writes where Quartus placed the cells of a compiled project, and its slowest
# paths, to a small text file that Uptelier shows as a floorplan.
#
# In the folder of the project, after a compile (or after the Fitter):
#
#   quartus_sta -t /path/to/hearthbay/scripts/quartus-floorplan.tcl top
#   quartus_sta -t .../quartus-floorplan.tcl top out/chip.floorplan  ;# another place
#   quartus_sta -t .../quartus-floorplan.tcl top 100   ;# the 100 slowest paths (50)
#
# "top" is the name of the project; without it, the one project in this folder.
# Where a script or the Timing Analyzer's console has the project open already,
# source this file there, then: uptelier_floorplan ?file? ?paths?
#
# It changes nothing but Quartus's own notes in the project's db folder. The
# file has the form vivado-floorplan.tcl describes, with these differences:
#
#   info  rows  up                             row 0 is at the bottom
#   info  nowhere  n                           cells whose place has no column and row
#   info  corner  name                         the conditions the paths are for
#   path  ... levels  from-clock
#   hop   cell  pin  delay  wire|cell          the delay up to that pin

namespace eval ::uptelier {
  proc record {out args} {
    set fields {}
    foreach a $args { lappend fields [string map [list \t { } \n { } \r { }] $a] }
    puts $out [join $fields \t]
  }
  # An option that this version or this object does not have is no reason to stop.
  proc ask {command object option} {
    if {[catch {$command $object $option} value]} { return "" }
    return $value
  }
}

proc uptelier_floorplan {{file ""} {paths 50}} {
  if {![is_project_open]} { error "Open a compiled project first." }
  if {$file eq ""} { set file "[get_current_revision].floorplan" }
  if {[catch {timing_netlist_exist} there]} { set there 0 }
  if {!$there} {
    create_timing_netlist
    read_sdc
    update_timing_netlist
  }

  # Written beside it and moved, so that a viewer never sees half of it.
  set part "$file.part"
  set failed [catch {
    set out [open $part w]
    fconfigure $out -encoding utf-8 -translation lf
    ::uptelier::write $out $paths
  } message options]
  catch {close $out}
  if {!$there} { delete_timing_netlist }
  if {$failed} {
    file delete $part
    return -options $options $message
  }
  file rename -force $part $file
  puts "Uptelier: $message to [file normalize $file]"
  return $file
}

# Its name from before Uptelier.
proc hearthbay_floorplan {args} { uplevel 1 [list uptelier_floorplan {*}$args] }

proc ::uptelier::write {out paths} {
  set version ""
  regexp {Version (\S+)} $::quartus(version) - version
  record $out uptelier-floorplan 1
  record $out info tool "Quartus $version"
  record $out info design [get_current_revision]
  record $out info part [get_global_assignment -name DEVICE]
  record $out info rows up

  # The conditions under which it is slowest, of those the chip is checked for.
  set worst ""
  set corner ""
  if {[catch {get_operating_conditions} before]} { set before "" }
  if {$paths > 0} {
    catch {
      foreach_in_collection c [get_available_operating_conditions] {
        set_operating_conditions $c
        update_timing_netlist
        foreach_in_collection p [get_timing_paths -setup -npaths 1] {
          set slack [get_path_info $p -slack]
          if {$worst eq "" || $slack < $worst} { set worst $slack; set corner $c }
        }
      }
    }
    if {$corner ne ""} {
      set_operating_conditions $corner
      update_timing_netlist
      record $out info corner [ask get_operating_conditions_info $corner -display_name]
    }
  }

  array set known {}
  set count 0
  set nowhere 0
  set unplaced 0
  set numbered {}
  foreach_in_collection c [get_cells -compatibility_mode *] {
    set name [get_cell_info $c -name]
    set loc [get_cell_info $c -location]
    set type [get_cell_info $c -wysiwyg_type]
    if {$loc eq ""} { incr unplaced; continue }
    if {![regexp {^([^_]+)_X(\d+)_Y(\d+)(?:_N(\d+))?} $loc - kind x y n]} { lappend numbered $name $type $loc; continue }
    record $out cell $name $type $x $y 0 1 N$n $loc $kind
    set known($name) 1
    incr count
  }
  if {$count == 0} { error "No cell of this design has a place. Run the Fitter first." }
  # A clock buffer or PLL is only numbered (CLKCTRL_G3, PLL_1).
  array set at {}
  foreach {name type loc} $numbered { if {[string match CLKCTRL* $loc]} { catch { around "$name|outclk" at } } }
  foreach {name type loc} $numbered {
    if {![info exists at($loc)]} { incr nowhere; continue }
    record $out cell $name $type {*}$at($loc) 0 1 $loc $loc [lindex [split $loc _] 0]
    set known($name) 1
    incr count
  }
  record $out info unplaced $unplaced
  record $out info nowhere $nowhere

  set found 0
  if {$paths > 0} {
    foreach_in_collection p [get_timing_paths -setup -npaths $paths -detail full_path] {
      set from [get_path_info $p -from]
      set to [get_path_info $p -to]
      record $out path [get_path_info $p -slack] [clock $p -to_clock] [ask get_node_info $from -name] [ask get_node_info $to -name] \
        [ask get_path_info $p -clock_relationship] [ask get_path_info $p -data_delay] [ask get_path_info $p -num_logic_levels] [clock $p -from_clock]
      # From the register that sends: before it is the way of the clock.
      set on 0
      foreach_in_collection q [get_path_info $p -arrival_points] {
        set node [ask get_point_info $q -node]
        if {$node eq ""} { continue }
        set delay [ask get_point_info $q -incremental_delay]
        if {!$on} { if {$node ne $from} { continue }; set on 1; set delay 0 }
        # A register's node has a longer name than its cell.
        set name [ask get_cell_info [ask get_node_info $node -cell] -name]
        if {![info exists known($name)]} { continue }
        set pin [ask get_node_info $node -name]
        if {[string first "$name|" $pin] == 0} { set pin [string range $pin [string length $name]+1 end] } else { set pin "" }
        record $out hop $name $pin $delay [expr {[ask get_point_info $q -type] eq "ic" ? "wire" : "cell"}]
      }
      incr found
    }
  }
  record $out end
  if {$corner ne "" && $before ne ""} { catch { set_operating_conditions $before; update_timing_netlist } }
  return "$count cells and $found paths"
}
# On the way to a pin, the wires that enter and leave such a place say where it is.
proc ::uptelier::around {pin places} {
  upvar 1 $places at
  foreach_in_collection p [get_path -to [get_pins -compatibility_mode $pin] -npaths 1 -show_routing] {
    set wire ""
    set block ""
    foreach_in_collection q [get_path_info $p -arrival_points] {
      set loc [ask get_point_info $q -location]
      if {[ask get_point_info $q -type] eq "re"} {
        if {$loc eq $block} { continue }
        set wire ""
        if {[regexp {^(?:CLK|PLL).*_X(\d+)_Y(\d+)} $loc - x y]} {
          set wire [list $x $y]
          if {$block ne "" && ![info exists at($block)]} { set at($block) $wire }
        }
        set block ""
      } elseif {[regexp {^(?:CLKCTRL|PLL)_[^XY]+$} $loc]} {
        if {$wire ne ""} { set at($loc) $wire }
        set block $loc
      } elseif {$loc ne ""} {
        set wire ""
        set block ""
      }
    }
  }
}
proc ::uptelier::clock {path option} {
  return [ask get_clock_info [ask get_path_info $path $option] -name]
}

# Run by quartus_sta -t: no project is open yet.
if {![is_project_open]} {
  if {[catch {
    lassign $quartus(args) project file paths
    # PowerShell drops an empty argument: "top 100" is then what is left.
    if {$paths eq "" && [string is integer -strict $file]} { set paths $file; set file "" }
    if {$paths eq ""} { set paths 50 }
    if {![string is integer -strict $paths]} { error "\"$paths\" is not a number of paths." }
    if {$project eq ""} {
      set all [glob -nocomplain *.qpf]
      if {[llength $all] != 1} { error "Say which project: quartus_sta -t [info script] <project>. In this folder: [expr {[llength $all] ? [join $all {, }] : "none"}]." }
      set project [lindex $all 0]
    }
    project_open -current_revision $project
    uptelier_floorplan $file $paths
    project_close
  } message]} {
    regsub {^ERROR: *} $message {} message
    post_message -type error "Uptelier: $message"
    qexit -error
  }
}
